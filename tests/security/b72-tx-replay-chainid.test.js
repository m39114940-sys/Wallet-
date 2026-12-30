import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalTxId, TxReplayGuard, validateChainId, acceptTransaction } from "../../node/tx-security.js";

test("B72 tx: canonical id stable", () => {
  const tx = { chainId: "c1", from: "a", to: "b", amount: "1", nonce: 0, publicKey: "0".repeat(64), signature: "0".repeat(128) };
  const id1 = canonicalTxId(tx);
  const id2 = canonicalTxId({ ...tx });
  assert.equal(id1, id2);
  assert.match(id1, /^[0-9a-f]{64}$/);
});

test("B72 tx: chainId mismatch rejected", () => {
  const tx = { chainId: "c2", from: "a", to: "b", amount: "1", nonce: 0 };
  assert.throws(() => validateChainId(tx, "c1"), (e) => e.code === "TX_CHAIN_ID_MISMATCH");
});

test("B72 tx: replay rejected", () => {
  const guard = new TxReplayGuard();
  const tx = { chainId: "c1", from: "a", to: "b", amount: "1", nonce: 0, publicKey: "0".repeat(64), signature: "0".repeat(128) };
  const id = canonicalTxId(tx);
  guard.mark("c1", id);
  assert.throws(() => guard.check("c1", id), (e) => e.code === "TX_REPLAY");
});

test("B72 tx: acceptTransaction atomic on apply failure", async () => {
  const guard = new TxReplayGuard();
  const tx = { chainId: "c1", from: "a", to: "b", amount: "1", nonce: 0, publicKey: "0".repeat(64), signature: "0".repeat(128) };
  let applied = false;
  await assert.rejects(() => acceptTransaction({
    tx, expectedChainId: "c1", replayGuard: guard,
    apply: async () => { applied = true; throw new Error("boom"); },
  }));
  const id = canonicalTxId(tx);
  assert.equal(applied, true);
  assert.equal(guard.has("c1", id), false);
});
