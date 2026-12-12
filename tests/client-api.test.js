import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createClientApiServer } from "../node/client-api.js";
import { createTlsIdentity } from "../node/tls.js";
import { txId } from "../chain/core.js";

function request(server, { method = "GET", path, body, origin, contentType = "application/json" }) {
  return new Promise((resolve, reject) => {
    // The test uses a disposable self-signed certificate; production clients must validate
    // a publicly trusted server certificate and must not disable certificate validation.
    const options = {
      hostname: "127.0.0.1",
      port: server.address().port,
      path,
      method,
      ca: server.testCa,
        servername: server.testServername,
      headers: {
        ...(body === undefined ? {} : { "content-type": contentType }),
        ...(origin === undefined ? {} : { origin }),
      },
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8") ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null,
      }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(Buffer.isBuffer(body) ? body : typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function withServer(run, options = {}) {
  const { nodeOverrides = {}, ...serverOptions } = options;
  const tls = createTlsIdentity("snn-client-api-server");
  const calls = [];
  const pendingTransaction = { from: "SNN1pending", to: "SNN1recipient", amount: "5", nonce: 4, signature: "pending" };
  const confirmedTransaction = { from: "SNN1sender", to: "SNN1recipient", amount: "7", nonce: 2, signature: "confirmed" };
  const node = {
    genesis: { chainId: "snn-testnet-client-api" },
    status: () => ({ chainId: "snn-testnet-client-api", height: 12, tipHash: "a".repeat(64), peers: ["private-peer"] }),
    balance: (address) => ({ address, units: "42", nonce: 3 }),
    mempool: new Map([[txId(pendingTransaction), pendingTransaction]]),
    blocks: [{ height: 12, hash: "c".repeat(64), txs: [confirmedTransaction] }],
    findSnnTransaction: (id) => {
      for (const block of node.blocks) for (const transaction of block.txs ?? []) {
        if (txId(transaction) === id) return { height: block.height, blockHash: block.hash, transaction };
      }
      return null;
    },
    mempoolState: { ledger: { balanceOf: () => 31n, nextNonce: () => 4 } },
    run: (fn) => fn(),
    submitTx: async (transaction) => {
      calls.push(transaction);
      return { txId: "b".repeat(64), status: "accepted" };
    },
    ...nodeOverrides,
  };
  const server = createClientApiServer(node, { tlsOptions: { key: tls.key, cert: tls.cert }, ...serverOptions });
  // Trust only this test server certificate and retain normal hostname verification.
  server.testCa = tls.cert;
  server.testServername = "snn-client-api-server";
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try { await run(server, calls); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test("client API exposes bounded capabilities, status and balance without peer metadata", async () => {
  await withServer(async (server) => {
    const capabilities = await request(server, { path: "/client/v1/capabilities" });
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.body.chainId, "snn-testnet-client-api");
    assert.equal(capabilities.body.version, 1);
    assert.equal(capabilities.body.finality.includes("gateway-reported"), true);

    const status = await request(server, { path: "/client/v1/status" });
    assert.equal(status.status, 200);
    assert.equal(status.body.height, 12);
    assert.equal(Object.hasOwn(status.body, "peers"), false);

    const balance = await request(server, { path: "/client/v1/balance?address=snn1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    assert.equal(balance.status, 200);
    assert.equal(balance.body.units, "42");
    assert.equal(balance.body.nonce, 3);
    assert.equal(balance.body.pendingUnits, "31");
    assert.equal(balance.body.pendingNonce, 4);
    assert.equal(balance.body.observation, "gateway-reported");
  });
});

test("client API rejects malformed wallet addresses before reading balances", async () => {
  await withServer(async (server) => {
    const result = await request(server, { path: "/client/v1/balance?address=snn1invalid" });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "BAD_ADDRESS");
  });
});

test("client API forwards only an already-signed transaction and never reports finality", async () => {
  const transaction = { from: "SNN1a", to: "SNN1b", amount: "1", nonce: 0, signature: "signed" };
  await withServer(async (server, calls) => {
    const result = await request(server, { method: "POST", path: "/client/v1/transactions", body: { transaction } });
    assert.equal(result.status, 202);
    assert.deepEqual(calls, [transaction]);
    assert.match(result.body.finality, /not block confirmation/);
  });
});

test("client API reports pending, confirmed and unknown SNN transaction status without exposing payloads", async () => {
  const pendingId = txId({ from: "SNN1pending", to: "SNN1recipient", amount: "5", nonce: 4, signature: "pending" });
  const confirmedId = txId({ from: "SNN1sender", to: "SNN1recipient", amount: "7", nonce: 2, signature: "confirmed" });
  await withServer(async (server) => {
    const pending = await request(server, { path: "/client/v1/transactions/" + pendingId });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.status, "pending");
    assert.equal(Object.hasOwn(pending.body, "signature"), false);
    const confirmed = await request(server, { path: "/client/v1/transactions/" + confirmedId });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.status, "confirmed");
    assert.equal(confirmed.body.height, 12);
    assert.equal(confirmed.body.blockHash, "c".repeat(64));
    assert.equal(Object.hasOwn(confirmed.body, "signature"), false);
    const unknown = await request(server, { path: "/client/v1/transactions/" + "d".repeat(64) });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.status, "unknown");
    const malformed = await request(server, { path: "/client/v1/transactions/not-a-hash" });
    assert.equal(malformed.status, 404);
  });
});

test("client API does not expose peer, validator, Witness, block or arbitrary RPC routes", async () => {
  await withServer(async (server) => {
    for (const path of ["/identity", "/hello", "/peers", "/consensus", "/block", "/sync", "/rpc", "/client/v1/validators"]) {
      const result = await request(server, { path });
      assert.equal(result.status, 404, path);
    }
  });
});

test("client API rejects disallowed browser origins and only grants exact configured origins", async () => {
  await withServer(async (server) => {
    const denied = await request(server, { path: "/client/v1/status", origin: "https://evil.example" });
    assert.equal(denied.status, 403);
  }, { allowedOrigins: ["https://wallet.example"] });

  await withServer(async (server) => {
    const allowed = await request(server, { path: "/client/v1/status", origin: "https://wallet.example" });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers["access-control-allow-origin"], "https://wallet.example");
    const preflight = await request(server, { method: "OPTIONS", path: "/client/v1/transactions", origin: "https://wallet.example" });
    assert.equal(preflight.status, 204);
  }, { allowedOrigins: ["https://wallet.example"] });
});

test("client API validates transaction content type and exact request shape", async () => {
  await withServer(async (server, calls) => {
    const wrongType = await request(server, { method: "POST", path: "/client/v1/transactions", body: { transaction: {} }, contentType: "text/plain" });
    assert.equal(wrongType.status, 415);
    const spoofedType = await request(server, { method: "POST", path: "/client/v1/transactions", body: { transaction: {} }, contentType: "application/jsonp" });
    assert.equal(spoofedType.status, 415);
    const extra = await request(server, { method: "POST", path: "/client/v1/transactions", body: { transaction: {}, role: "validator" } });
    assert.equal(extra.status, 400);
    const missing = await request(server, { method: "POST", path: "/client/v1/transactions", body: {} });
    assert.equal(missing.status, 400);
    assert.equal(calls.length, 0);
  });
});

test("client API hides unexpected coded internal errors instead of leaking implementation details", async () => {
  await withServer(async (server) => {
    const result = await request(server, { path: "/client/v1/balance?address=snn1" + "a".repeat(40) });
    assert.equal(result.status, 500);
    assert.equal(result.body.code, "INTERNAL");
    assert.equal(result.body.error, "internal error");
    assert.equal(JSON.stringify(result.body).includes("private filesystem path"), false);
  }, { nodeOverrides: { balance: () => { const error = new Error("private filesystem path"); error.code = "EIO"; throw error; } } });
});

test("client API rejects oversized JSON bodies", async () => {
  await withServer(async (server, calls) => {
    const result = await request(server, { method: "POST", path: "/client/v1/transactions", body: { transaction: { data: "x".repeat(70_000) } } });
    assert.equal(result.status, 413);
    assert.equal(calls.length, 0);
  });
});

test("client API requires a separate TLS server identity and valid origin configuration", () => {
  const node = { status() {}, balance() {}, submitTx() {}, run() {} };
  assert.throws(() => createClientApiServer(node), /separate HTTPS/);
  const tls = createTlsIdentity("snn-client-api-config-test");
  assert.throws(() => createClientApiServer(node, { tlsOptions: { key: tls.key, cert: tls.cert }, allowedOrigins: ["*"] }), /exact HTTP/);
});


test("client API rejects duplicate JSON keys at every nesting level", async () => {
  await withServer(async (server, calls) => {
    for (const body of [
      '{"transaction":{"from":"a","from":"b"}}',
      '{"transaction":{},"transaction":{}}',
    ]) {
      const result = await request(server, { method: "POST", path: "/client/v1/transactions", body });
      assert.equal(result.status, 400);
      assert.equal(result.body.code, "DUPLICATE_JSON_KEY");
    }
    assert.equal(calls.length, 0);
  });
});

test("client API rejects malformed UTF-8 instead of silently replacing invalid bytes", async () => {
  await withServer(async (server, calls) => {
    const body = Buffer.from([0x7b, 0x22, 0x74, 0x72, 0x61, 0x6e, 0x73, 0x61, 0x63, 0x74, 0x69, 0x6f, 0x6e, 0x22, 0x3a, 0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d, 0x7d]);
    const result = await request(server, { method: "POST", path: "/client/v1/transactions", body });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "INVALID_UTF8");
    assert.equal(calls.length, 0);
  });
});

test("client API rejects duplicate keys whose JSON escape spellings decode identically", async () => {
  await withServer(async (server, calls) => {
    const body = '{"transaction":{"a":1,"\\u0061":2}}';
    const result = await request(server, { method: "POST", path: "/client/v1/transactions", body });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "DUPLICATE_JSON_KEY");
    assert.equal(calls.length, 0);
  });
});

test("client API rejects a UTF-8 BOM instead of silently stripping it", async () => {
  await withServer(async (server, calls) => {
    const body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"transaction":{}}', "utf8"),
    ]);
    const result = await request(server, { method: "POST", path: "/client/v1/transactions", body });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "BAD_JSON");
    assert.equal(calls.length, 0);
  });
});

test("client API enforces the strict JSON nesting boundary", async () => {
  await withServer(async (server, calls) => {
    const acceptedDepth = "[".repeat(256) + "0" + "]".repeat(256);
    const rejectedDepth = "[".repeat(257) + "0" + "]".repeat(257);
    const accepted = await request(server, { method: "POST", path: "/client/v1/transactions", body: acceptedDepth });
    assert.equal(accepted.status, 400);
    assert.equal(accepted.body.code, "BAD_TRANSACTION_REQUEST");
    const rejected = await request(server, { method: "POST", path: "/client/v1/transactions", body: rejectedDepth });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, "BAD_JSON");
    assert.equal(calls.length, 0);
  });
});


test("client API enforces the byte cap across multiple chunked request-body chunks", async () => {
  await withServer(async (server, calls) => {
    const payload = Buffer.from(JSON.stringify({ transaction: { data: "x".repeat(70_000) } }));
    const result = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "127.0.0.1",
        port: server.address().port,
        path: "/client/v1/transactions",
        method: "POST",
        ca: server.testCa,
        servername: server.testServername,
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
      }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({
          status: res.statusCode,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        }));
      });
      req.on("error", reject);
      req.write(payload.subarray(0, 1024));
      req.write(payload.subarray(1024, 32_768));
      req.end(payload.subarray(32_768));
    });
    assert.equal(result.status, 413);
    assert.equal(result.body.code, "BODY_TOO_LARGE");
    assert.equal(calls.length, 0, "oversized chunked requests must never reach transaction submission");
  });
});

test("client API request timeout closes a stalled upload before transaction submission", async () => {
  await withServer(async (server, calls) => {
    server.requestTimeout = 100;
    server.headersTimeout = 1_000;
    const result = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "127.0.0.1",
        port: server.address().port,
        path: "/client/v1/transactions",
        method: "POST",
        ca: server.testCa,
        servername: server.testServername,
        headers: { "content-type": "application/json" },
      }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", (error) => {
        if (["ECONNRESET", "EPIPE"].includes(error.code)) resolve({ status: 0, error: error.code });
        else reject(error);
      });
      req.write('{"transaction":');
      // Intentionally leave the request body incomplete past the configured request timeout.
    });
    assert.ok(result.status === 408 || result.status === 0, JSON.stringify(result));
    assert.equal(calls.length, 0, "a stalled request must never reach transaction submission");
  });
});
