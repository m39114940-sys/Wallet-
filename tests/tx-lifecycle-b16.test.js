import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TransactionLifecycle, TX_STATES } from "../node/tx-lifecycle.js";

test("happy path and receipt", async () => {
  const lc = new TransactionLifecycle();
  const tx = { from: "a", to: "b", amount: 5, nonce: 1 };
  const id = lc.receive(tx).txId;
  lc.validate(id);
  lc.accept(id);
  lc.pend(id);
  const receipt = await lc.execute(id, { execute: async () => ({ ok: true, feesDeducted: 3, refunded: 1, block: 7 }) });
  assert.equal(receipt.txId, id);
  assert.equal(lc.status(id).state, "Executed");
  assert.equal(lc.checkInvariants().ok, true);
});

test("replay is no-op", async () => {
  const lc = new TransactionLifecycle();
  const tx = { from: "a", to: "b", amount: 5, nonce: 2 };
  const id = lc.receive(tx).txId;
  lc.validate(id); lc.accept(id); lc.pend(id);
  const r1 = await lc.execute(id, { execute: async () => ({ ok: true, feesDeducted: 2, block: 9 }) });
  const r2 = await lc.execute(id, { execute: async () => ({ ok: true, feesDeducted: 999, block: 999 }) });
  assert.deepEqual(r2, r1);
  assert.equal(lc.status(id).feesDeducted, 2n);
});

test("invalid transition throws", async () => {
  const lc = new TransactionLifecycle();
  const id = lc.receive({ x: 1 }).txId;
  await assert.rejects(() => lc.execute(id, {}), /TX_LIFECYCLE_INVALID_TRANSITION/);
});

test("restart resumes and invariants", async () => {
  const dir = mkdtempSync(join(tmpdir(), "txlc-"));
  try {
    const lc1 = new TransactionLifecycle({ dataDir: dir });
    const tx = { from: "a", to: "b", amount: 1, nonce: 3 };
    const id = lc1.receive(tx).txId;
    lc1.validate(id); lc1.accept(id); lc1.pend(id);
    await lc1.execute(id, { execute: async () => ({ ok: true, feesDeducted: 4, block: 11 }) });
    const lc2 = new TransactionLifecycle({ dataDir: dir });
    assert.equal(lc2.status(id).state, "Executed");
    assert.equal(lc2.receipt(id).feesDeducted, 4n);
    assert.equal(lc2.checkInvariants().ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejected insufficient balance", () => {
  const lc = new TransactionLifecycle();
  const id = lc.receive({ from: "a", amount: 100 }).txId;
  lc.validate(id);
  lc.reject(id, { reason: "insufficient balance" });
  lc.settle(id);
  assert.equal(lc.status(id).state, "Settled");
  assert.equal(lc.receipt(id), null);
});

test("failed execution refund", async () => {
  const lc = new TransactionLifecycle();
  const id = lc.receive({ from: "a", amount: 10 }).txId;
  lc.validate(id); lc.accept(id); lc.pend(id);
  const receipt = await lc.execute(id, { execute: async () => ({ ok: false, feesDeducted: 1, refunded: 9, block: 5 }) });
  assert.equal(receipt.feesDeducted, 1n);
  assert.equal(lc.status(id).refunded, 9n);
});

test("randomized invariants", async () => {
  const lc = new TransactionLifecycle();
  for (let i = 0; i < 200; i++) {
    const tx = { from: "a", to: "b", amount: i, nonce: i };
    const id = lc.receive(tx).txId;
    if (i % 3 === 0) {
      lc.validate(id); lc.accept(id); lc.pend(id);
      await lc.execute(id, { execute: async () => ({ ok: true, feesDeducted: 1, block: i }) });
      lc.settle(id);
    } else if (i % 3 === 1) {
      lc.validate(id);
      lc.reject(id, { reason: "bad" });
      lc.settle(id);
    } else {
      lc.validate(id); lc.accept(id); lc.pend(id);
      await lc.execute(id, { execute: async () => ({ ok: false, feesDeducted: 1, refunded: 1, block: i }) });
      lc.settle(id);
    }
  }
  assert.equal(lc.checkInvariants().ok, true);
});
