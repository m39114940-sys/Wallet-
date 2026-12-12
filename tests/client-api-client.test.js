import { test } from "node:test";
import assert from "node:assert/strict";
import { ClientApiClient, ClientApiError } from "../js/client-api-client.js";

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("wallet API client accepts HTTPS origin only", () => {
  assert.throws(() => new ClientApiClient("http://relay.example"), ClientApiError);
  assert.throws(() => new ClientApiClient("https://relay.example/client/v1"), ClientApiError);
  assert.throws(() => new ClientApiClient("https://user:pass@relay.example"), ClientApiError);
  assert.equal(new ClientApiClient("https://relay.example/").endpoint, "https://relay.example");
});

test("connect validates API version, capabilities, chain ID and status", async () => {
  const calls = [];
  const client = new ClientApiClient("https://relay.example", async (url, options) => {
    calls.push({ url, options });
    return url.endsWith("/capabilities")
      ? response({ api: "snn-wallet-client", version: 1, chainId: "snn-testnet", capabilities: ["status", "snn-balance", "signed-snn-transaction-submit", "snn-transaction-status"] })
      : response({ chainId: "snn-testnet", height: 9, tipHash: "a".repeat(64) });
  });
  const connected = await client.connect("snn-testnet");
  assert.equal(connected.status.height, 9);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.cache, "no-store");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[0].options.referrerPolicy, "no-referrer");
  assert.equal(calls[0].options.headers.accept, "application/json");
});

test("connect fails closed for a different network or malformed status", async () => {
  const wrongChain = new ClientApiClient("https://relay.example", async () =>
    response({ api: "snn-wallet-client", version: 1, chainId: "other", capabilities: ["snn-balance", "signed-snn-transaction-submit"] }));
  await assert.rejects(() => wrongChain.connect("snn-testnet"), (err) => err.code === "NETWORK_MISMATCH");

  let count = 0;
  const badStatus = new ClientApiClient("https://relay.example", async () => {
    count += 1;
    return count === 1
      ? response({ api: "snn-wallet-client", version: 1, chainId: "snn-testnet", capabilities: ["snn-balance", "signed-snn-transaction-submit"] })
      : response({ chainId: "snn-testnet", height: "9" });
  });
  await assert.rejects(() => badStatus.connect("snn-testnet"), (err) => err.code === "BAD_STATUS");
});

test("balance parsing accepts only exact address, integer units and safe nonce", async () => {
  const address = "snn1abc";
  const client = new ClientApiClient("https://relay.example", async (url) =>
    response({ address, units: "123000000", nonce: 4, observation: "gateway-reported" }));
  const balance = await client.getBalance(address);
  assert.equal(balance.units, "123000000");
  assert.equal(balance.nonce, 4);
  assert.equal(balance.pendingUnits, "123000000");
  assert.equal(balance.pendingNonce, 4);

  const malformed = new ClientApiClient("https://relay.example", async () =>
    response({ address, units: "1.2", nonce: 4 }));
  await assert.rejects(() => malformed.getBalance(address), (err) => err.code === "BAD_BALANCE");

  const invalidPendingNonce = new ClientApiClient("https://relay.example", async () =>
    response({ address, units: "100", nonce: 4, pendingUnits: "90", pendingNonce: 3 }));
  await assert.rejects(() => invalidPendingNonce.getBalance(address), (err) => err.code === "BAD_BALANCE");
});

test("submit sends only the signed transaction envelope and requires pending acknowledgement", async () => {
  let captured;
  const client = new ClientApiClient("https://relay.example", async (url, options) => {
    captured = { url, options };
    return response({ txId: "b".repeat(64), status: "accepted", finality: "pending; acceptance is not block confirmation" }, 202);
  });
  const transaction = { chainId: "snn-testnet", from: "snn1a", to: "snn1b", amount: "1.000000", nonce: 0, publicKey: "pub", signature: "sig" };
  const result = await client.submitTransaction(transaction);
  assert.equal(result.status, "accepted");
  assert.equal(captured.url, "https://relay.example/client/v1/transactions");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(captured.options.body), { transaction });
});

test("transaction status lookup validates IDs and pending/confirmed/unknown responses", async () => {
  const id = "a".repeat(64);
  const client = new ClientApiClient("https://relay.example", async (url) => {
    assert.equal(url, "https://relay.example/client/v1/transactions/" + id);
    return response({ txId: id, status: "confirmed", height: 5, blockHash: "b".repeat(64) });
  });
  const result = await client.getTransactionStatus(id);
  assert.equal(result.status, "confirmed");
  assert.equal(result.height, 5);
  await assert.rejects(() => client.getTransactionStatus("bad-id"), (err) => err.code === "BAD_TRANSACTION_ID");
  const malformed = new ClientApiClient("https://relay.example", async () => response({ txId: id, status: "confirmed", height: -1, blockHash: "b".repeat(64) }));
  await assert.rejects(() => malformed.getTransactionStatus(id), (err) => err.code === "BAD_TRANSACTION_STATUS");
});

test("API errors are surfaced with stable code and status", async () => {
  const client = new ClientApiClient("https://relay.example", async () =>
    response({ error: "rate limited", code: "RATE_LIMITED" }, 429));
  await assert.rejects(() => client.request("/client/v1/status"), (err) =>
    err instanceof ClientApiError && err.code === "RATE_LIMITED" && err.status === 429);
});
