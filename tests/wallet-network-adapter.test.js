import { test } from "node:test";
import assert from "node:assert/strict";
import { WalletNetworkAdapter } from "../node/wallet-network-adapter.js";

function mockFetch(responses) {
  let i = 0;
  return async (url, opts) => {
    const r = responses[i++];
    return {
      ok: r.ok ?? true,
      status: r.status ?? 200,
      json: async () => r.body,
    };
  };
}

test("connect synced", async () => {
  const f = mockFetch([{ body: { chainId: "c", feeUnits: 1 } }]);
  const a = new WalletNetworkAdapter({ fetchImpl: f });
  const s = await a.connect("http://localhost:8080");
  assert.equal(s, "synced");
  assert.equal(a.chainId, "c");
});

test("connect no node -> offline", async () => {
  const a = new WalletNetworkAdapter({ fetchImpl: async () => { throw new Error("net"); } });
  const s = await a.connect("http://localhost:8080");
  assert.equal(s, "offline");
});

test("connect empty url -> offline", async () => {
  const a = new WalletNetworkAdapter();
  const s = await a.connect("");
  assert.equal(s, "offline");
});

test("fetchAccount requires synced", async () => {
  const a = new WalletNetworkAdapter();
  await assert.rejects(() => a.fetchAccount("addr"), /not synced/);
});

test("fetchAccount works", async () => {
  const f = mockFetch([{ body: { chainId: "c", feeUnits: 1 } }, { body: { balance: 5 } }]);
  const a = new WalletNetworkAdapter({ fetchImpl: f });
  await a.connect("http://localhost:8080");
  const acc = await a.fetchAccount("addr");
  assert.equal(acc.balance, 5);
});

test("broadcast rejected surfaces node error", async () => {
  const f = mockFetch([{ body: { chainId: "c", feeUnits: 1 } }, { ok: false, status: 400, body: { message: "bad tx", code: "BAD_TX" } }]);
  const a = new WalletNetworkAdapter({ fetchImpl: f });
  await a.connect("http://localhost:8080");
  await assert.rejects(() => a.broadcast({}), (e) => e.code === "BAD_TX");
});

test("reconnect after drop", async () => {
  const f = mockFetch([{ body: { chainId: "c", feeUnits: 1 } }, { body: { chainId: "c", feeUnits: 1 } }]);
  const a = new WalletNetworkAdapter({ fetchImpl: f });
  await a.connect("http://localhost:8080");
  a.disconnect();
  assert.equal(a.state, "offline");
  const s = await a.connect("http://localhost:8080");
  assert.equal(s, "synced");
});

test("never show unfetched balances", async () => {
  const a = new WalletNetworkAdapter();
  assert.equal(a.account, null);
});
