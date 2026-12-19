import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock, createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { createWalletApiServer, walletHistory } from "../node/wallet-api.js";
import { fetchAccount, fetchHistory, fetchNodeStatus, submitTransfer, NodeApiError } from "../js/node-client.js";
import { makeAccount, signedTransfer } from "./helpers.js";

async function setup(t, { limiter } = {}) {
  const chainId = "snn-wallet-api";
  const dir = mkdtempSync(join(tmpdir(), "snn-wallet-api-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  const server = createWalletApiServer(node, limiter ? { limiter } : undefined);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // The browser client uses relative URLs on the page origin; tests point them at the server.
  const fetchFn = (path, init) => fetch(`${base}${path}`, init);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { chainId, node, alice, bob, base, fetchFn, server };
}

test("wallet API reports status, account and pending nonce through the browser client", async (t) => {
  const { chainId, node, alice, bob, fetchFn, server } = await setup(t);

  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.requestTimeout, 15_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  assert.equal(server.maxHeaderSize, 16 * 1024);
  assert.equal(server.maxHeadersCount, 32);
  assert.equal(server.maxConnections, 128);
  assert.equal(server.maxRequestsPerSocket, 100);

  const status = await fetchNodeStatus(fetchFn);
  assert.equal(status.chainId, chainId);
  assert.equal(status.height, node.status().height);
  assert.equal(typeof status.feeUnits, "bigint");

  const before = await fetchAccount(fetchFn, alice.address);
  assert.equal(before.units, 100_000_000n);
  assert.equal(before.nonce, 0);
  assert.equal(before.pendingNonce, 0);

  const tx = await signedTransfer(alice, bob.address, "2.5", 0);
  const result = await submitTransfer(fetchFn, tx);
  assert.equal(result.status, "accepted");
  assert.equal((await submitTransfer(fetchFn, tx)).status, "known");

  const after = await fetchAccount(fetchFn, alice.address);
  assert.equal(after.nonce, 0, "confirmed nonce only moves when a block commits");
  assert.equal(after.pendingNonce, 1, "the next transfer must use the nonce after the pending one");

  const history = await fetchHistory(fetchFn, bob.address);
  assert.equal(history.length, 1);
  assert.deepEqual(
    { from: history[0].from, to: history[0].to, amount: history[0].amount, status: history[0].status, height: history[0].height },
    { from: alice.address, to: bob.address, amount: 2_500_000n, status: "pending", height: null },
  );
});

test("wallet API lists committed transfers newest first with their block height", async (t) => {
  const { node, alice, bob } = await setup(t);
  const tx0 = await signedTransfer(alice, bob.address, "1", 0);
  const tx1 = await signedTransfer(alice, bob.address, "2", 1);
  await node.submitTx(tx0);
  await node.submitTx(tx1);
  // Commit the pending transfers with the node's own assemble/apply/commit path.
  const block = await node.assemble([]);
  const next = await applyBlock(node.state, block, node.tip, node.genesis, node.blocks);
  await node.commitBlock(block, next);
  assert.equal(node.mempool.size, 0);
  const history = walletHistory(node, alice.address);
  assert.equal(history.transactions.length, 2);
  assert.deepEqual(history.transactions.map((x) => x.nonce), [1, 0]);
  assert.ok(history.transactions.every((x) => x.status === "confirmed" && x.height >= 1));
});

test("wallet API refuses malformed, oversized, cross-site style and extended transaction bodies", async (t) => {
  const { alice, bob, base, fetchFn } = await setup(t);
  const tx = await signedTransfer(alice, bob.address, "1", 0);
  const post = (body, type = "application/json") =>
    fetch(`${base}/wallet-api/v1/tx`, { method: "POST", headers: { "content-type": type }, body });

  let res = await post(JSON.stringify(tx), "text/plain");
  assert.equal(res.status, 415);
  res = await post("{");
  assert.equal(res.status, 400);
  res = await post(JSON.stringify({ ...tx, type: "withdraw" }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "BAD_TX");
  const duplicateAmount = JSON.stringify(tx).replace('"nonce":', '"am\\u006funt":"99","nonce":');
  res = await post(duplicateAmount);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "BAD_JSON", "escaped duplicate keys must be rejected before transaction validation");
  res = await post(JSON.stringify({ ...tx, pad: "x".repeat(9000) }));
  assert.equal(res.status, 413);

  const forged = { ...tx, amount: "99" };
  await assert.rejects(submitTransfer(fetchFn, forged), (err) => err instanceof NodeApiError && err.status === 400);

  res = await fetch(`${base}/wallet-api/v1/account?address=nope`);
  assert.equal(res.status, 400);
  res = await fetch(`${base}/wallet-api/v1/status`, { method: "POST" });
  assert.equal(res.status, 405);
  res = await fetch(`${base}/blocks`);
  assert.equal(res.status, 404, "peer routes are never reachable through the wallet listener");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("wallet API rejects malformed UTF-8 request bodies before JSON parsing", async (t) => {
  const { base } = await setup(t);
  const malformed = new Uint8Array([
    0x7b, 0x22, 0x63, 0x68, 0x61, 0x69, 0x6e, 0x49, 0x64, 0x22, 0x3a, 0x22,
    0x73, 0x6e, 0x6e, 0x2d, 0xff, 0x22, 0x7d,
  ]);
  const response = await fetch(`${base}/wallet-api/v1/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: malformed,
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, "BAD_JSON");
});

test("wallet API caps total request rate", async (t) => {
  let allowed = 2;
  const { base } = await setup(t, { limiter: (key) => { assert.equal(key, "wallet-api"); return allowed-- > 0; } });
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await fetch(`${base}/wallet-api/v1/status`)).status);
  assert.deepEqual(codes, [200, 200, 429]);
});

test("browser client rejects node answers that do not match what it asked for", async () => {
  const address = (await makeAccount("snn-wallet-api")).address;
  const reply = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
  await assert.rejects(
    fetchAccount(reply({ address: "snn1" + "e".repeat(40), units: "1", nonce: 0, pendingNonce: 0 }), address),
    { code: "NODE_BAD_RESPONSE" },
  );
  await assert.rejects(fetchAccount(reply({ address, units: "-1", nonce: 0, pendingNonce: 0 }), address), { code: "NODE_BAD_RESPONSE" });
  await assert.rejects(fetchAccount(reply({ address, units: "1", nonce: 2, pendingNonce: 1 }), address), { code: "NODE_BAD_RESPONSE" });
  await assert.rejects(fetchNodeStatus(reply({ error: "busy", code: "RATE_LIMITED" }, 429)), { code: "RATE_LIMITED" });
  await assert.rejects(fetchNodeStatus(async () => { throw new TypeError("offline"); }), { code: "NODE_UNREACHABLE" });
});


test("wallet API does not expose withdrawals, card, bank or payment rails", async (t) => {
  const { base } = await setup(t);
  for (const route of ["/withdraw", "/payment", "/card", "/bank", "/treasury"]) {
    const response = await fetch(`${base}/wallet-api/v1${route}`, { method: "GET" });
    assert.equal(response.status, 404, `${route} must remain outside the Testnet wallet API`);
    const body = await response.json();
    assert.equal(body.code, "NOT_FOUND");
  }
});


test("wallet API does not enable cross-origin browser access or preflight", async (t) => {
  const { base } = await setup(t);
  const status = await fetch(`${base}/wallet-api/v1/status`, {
    headers: { origin: "https://attacker.example" },
  });
  assert.equal(status.status, 200);
  assert.equal(status.headers.get("access-control-allow-origin"), null);
  const preflight = await fetch(`${base}/wallet-api/v1/tx`, {
    method: "OPTIONS",
    headers: {
      origin: "https://attacker.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
});
