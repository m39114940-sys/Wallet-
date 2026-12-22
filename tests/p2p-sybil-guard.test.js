import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-sybil-guard.js";

test("per-ip limit enforced", () => {
  const g = new M.SybilGuard({ perIpLimit: 2, perSubnetLimit: 10, globalLimit: 100 });
  assert.equal(g.admit("1.2.3.4"), true);
  assert.equal(g.admit("1.2.3.4"), true);
  assert.throws(() => g.admit("1.2.3.4"), (e) => e.code === "P2P_SYBIL_IP_LIMIT_EXCEEDED");
});

test("subnet limit enforced", () => {
  const g = new M.SybilGuard({ perIpLimit: 10, perSubnetLimit: 2, globalLimit: 100 });
  g.admit("1.2.3.4");
  g.admit("1.2.3.5");
  assert.throws(() => g.admit("1.2.3.6"), (e) => e.code === "P2P_SYBIL_SUBNET_LIMIT_EXCEEDED");
});

test("global limit enforced", () => {
  const g = new M.SybilGuard({ perIpLimit: 10, perSubnetLimit: 10, globalLimit: 1 });
  g.admit("1.2.3.4");
  assert.throws(() => g.admit("5.6.7.8"), (e) => e.code === "P2P_SYBIL_GLOBAL_LIMIT_EXCEEDED");
});

test("release frees slot", () => {
  const g = new M.SybilGuard({ perIpLimit: 1, perSubnetLimit: 10, globalLimit: 100 });
  g.admit("1.2.3.4");
  g.release("1.2.3.4");
  assert.equal(g.admit("1.2.3.4"), true);
});

test("admission budget charge", () => {
  const b = new M.AdmissionBudget({ consensusBudget: 2, mempoolBudget: 2 });
  assert.equal(b.charge({ consensus: 1, mempool: 1 }), true);
  assert.throws(() => b.charge({ consensus: 2, mempool: 0 }), (e) => e.code === "P2P_ADMISSION_CONSENSUS_BUDGET_EXCEEDED");
});
