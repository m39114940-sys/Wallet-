import test from "node:test";
import assert from "node:assert/strict";
import * as L from "../node/p2p-mining-lease.js";

test("isLeaseActive", () => {
  const lease = { expiresAt: 2000, status: "active" };
  assert.equal(L.isLeaseActive(lease, 1000), true);
  assert.equal(L.isLeaseActive(lease, 3000), false);
});

test("shouldRenew within lead", () => {
  const lease = { expiresAt: 1050, status: "active" };
  assert.equal(L.shouldRenew(lease, 1000, 100), true);
  const lease2 = { expiresAt: 2000, status: "active" };
  assert.equal(L.shouldRenew(lease2, 1000, 100), false);
});

test("validateRenewal requires extension", () => {
  const lease = { expiresAt: 2000, status: "active" };
  assert.throws(() => L.validateRenewal({ lease, now: 1000, newExpiresAt: 1500 }), /MINING_LEASE_NO_EXTENSION|Error/);
  assert.equal(L.validateRenewal({ lease, now: 1000, newExpiresAt: 3000 }), true);
});

test("renewalRequestId", () => {
  assert.equal(L.renewalRequestId("abc", 1), "abc:renew:1");
});
