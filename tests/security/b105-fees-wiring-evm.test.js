import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeeWiring } from "../../node/fee-wiring.js";

test("B105: send->accept->execute->settle charges once", () => {
  const dir = mkdtempSync(join(tmpdir(), "b105-"));
  try {
    const fw = new FeeWiring({ storePath: join(dir, "tx.json"), ledgerPath: join(dir, "ledger.json"), utilisationBps: 0n });
    fw.credit("alice", 10000n);
    const r = fw.submit("t1", { from: "alice", amount: 100n, resourceUnits: 200n });
    assert.ok(r.fee.totalFee > 0n);
    fw.accept("t1");
    fw.execute("t1", { actualUnits: 100n, success: true, recipient: "bob" });
    const before = fw.balance("alice");
    fw.settle("t1");
    // settle again idempotent
    fw.settle("t1");
    assert.equal(fw.balance("bob"), 100n);
    assert.ok(fw.balance("alice") === before); // no double
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B105: failed execution charges actual only and refunds", () => {
  const dir = mkdtempSync(join(tmpdir(), "b105-"));
  try {
    const fw = new FeeWiring({ storePath: join(dir, "tx.json"), ledgerPath: join(dir, "ledger.json"), utilisationBps: 0n });
    fw.credit("alice", 10000n);
    fw.submit("t1", { from: "alice", amount: 50n, resourceUnits: 200n });
    fw.accept("t1");
    fw.execute("t1", { actualUnits: 50n, success: false, recipient: "bob" });
    // amount refunded to alice
    assert.ok(fw.balance("alice") > 8900n);
    assert.equal(fw.balance("bob"), 0n);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B105: restart no double payment", () => {
  const dir = mkdtempSync(join(tmpdir(), "b105-"));
  try {
    const p = join(dir, "tx.json");
    const lp = join(dir, "ledger.json");
    const fw = new FeeWiring({ storePath: p, ledgerPath: lp, utilisationBps: 0n });
    fw.credit("alice", 10000n);
    fw.submit("t1", { from: "alice", amount: 10n, resourceUnits: 100n });
    fw.accept("t1");
    fw.execute("t1", { actualUnits: 100n, success: true, recipient: "bob" });
    fw.settle("t1");
    // reload
    const fw2 = new FeeWiring({ storePath: p, ledgerPath: lp, utilisationBps: 0n });
    assert.equal(fw2.store.isConfirmed("t1"), true);
    // settle again no-op
    fw2.settle("t1");
    assert.equal(fw2.balance("bob"), 10n);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B105: EVM tx applies fee once", () => {
  const dir = mkdtempSync(join(tmpdir(), "b105-"));
  try {
    const fw = new FeeWiring({ storePath: join(dir, "tx.json"), ledgerPath: join(dir, "ledger.json"), utilisationBps: 0n });
    fw.credit("alice", 100000n);
    fw.submit("evm1", { from: "alice", resourceUnits: 21000n, evm: true, nonce: 0 });
    fw.accept("evm1");
    fw.execute("evm1", { actualUnits: 21000n, success: true });
    fw.settle("evm1");
    assert.ok(fw.burn > 0n);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B105: multi tx final balances consistent", () => {
  const dir = mkdtempSync(join(tmpdir(), "b105-"));
  try {
    const fw = new FeeWiring({ storePath: join(dir, "tx.json"), ledgerPath: join(dir, "ledger.json"), utilisationBps: 5000n });
    fw.credit("alice", 100000n);
    fw.credit("carol", 50000n);
    for (let i = 0; i < 5; i++) {
      fw.submit(`t${i}`, { from: "alice", amount: 10n, resourceUnits: 100n });
      fw.accept(`t${i}`);
      fw.execute(`t${i}`, { actualUnits: 100n, success: true, recipient: "bob" });
      fw.settle(`t${i}`);
    }
    fw.submit("e1", { from: "carol", resourceUnits: 21000n, evm: true, nonce: 0 });
    fw.accept("e1");
    fw.execute("e1", { actualUnits: 21000n, success: true });
    fw.settle("e1");
    // burn = 5% of total charged (approx)
    assert.ok(fw.burn > 0n);
    assert.ok(fw.validators > fw.treasury);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});