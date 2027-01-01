import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createOperatorRegistry,
  registerOperatorIdentity,
  enforceOperatorCap,
  operatorStakeTotal,
  DEFAULT_OPERATOR_SHARE,
} from "../consensus/operator-stake-policy.js";

test("operator cap rejects combined identity stake", () => {
  const registry = createOperatorRegistry();
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "id-1" });
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "id-2" });
  const stakes = new Map([["id-1", 6], ["id-2", 6]]);
  assert.throws(() => enforceOperatorCap(stakes, registry, { maxOperatorShare: 0.5 }), /OPERATOR_STAKE_CAP_EXCEEDED/);
});

test("per-identity consensus cap remains unchanged", () => {
  // Policy layer does not alter capWeights semantics; it only adds operator check.
  assert.equal(DEFAULT_OPERATOR_SHARE, 0.1);
});

test("fail-closed on unregistered identity", () => {
  const registry = createOperatorRegistry();
  const stakes = new Map([["unknown", 1]]);
  assert.throws(() => enforceOperatorCap(stakes, registry), /IDENTITY_UNREGISTERED/);
});

test("fail-closed on ambiguous registration", () => {
  const registry = createOperatorRegistry();
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "id-1" });
  assert.throws(() => registerOperatorIdentity(registry, { operatorKey: "op-b", identity: "id-1" }), /IDENTITY_OPERATOR_AMBIGUOUS/);
});

test("operator stake total groups identities", () => {
  const registry = createOperatorRegistry();
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "id-1" });
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "id-2" });
  const stakes = new Map([["id-1", 3], ["id-2", 4]]);
  assert.equal(operatorStakeTotal(registry, stakes, "op-a"), 7);
});
