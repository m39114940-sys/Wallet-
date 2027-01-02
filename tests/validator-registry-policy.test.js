import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isValidatorRegistryEnabled,
  normalizeValidatorRegistryConfig,
  createValidatorRegistry,
  registerOperatorIdentity,
  enforceOperatorCap,
  validateValidatorSet,
} from "../consensus/validator-registry-policy.js";

test("validator registry is off by default and current set is accepted", () => {
  assert.equal(isValidatorRegistryEnabled(), false);
  assert.equal(isValidatorRegistryEnabled({}), false);
  assert.equal(isValidatorRegistryEnabled({ consensus: {} }), false);
  assert.deepEqual(normalizeValidatorRegistryConfig(), { enabled: false });

  const stakes = new Map([["v1", 5], ["v2", 5]]);
  const result = validateValidatorSet({ stakes, config: { consensus: { validatorRegistry: { enabled: false } } } });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "legacy");
});

test("enabled registry rejects an operator above the limit", () => {
  const registry = createValidatorRegistry({ genesisValidators: ["v1", "v2", "v3"], activationHeight: 0 });
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "v1" });
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "v2" });
  registerOperatorIdentity(registry, { operatorKey: "op-b", identity: "v3" });

  const stakes = new Map([["v1", 6], ["v2", 6], ["v3", 1]]);
  const config = { consensus: { validatorRegistry: { enabled: true } } };
  assert.throws(
    () => validateValidatorSet({ stakes, config, registry, maxOperatorShare: 0.5 }),
    (e) => e.code === "OPERATOR_STAKE_CAP_EXCEEDED",
  );

  const okStakes = new Map([["v1", 3], ["v2", 3], ["v3", 6]]);
  assert.doesNotThrow(() => validateValidatorSet({ stakes: okStakes, config, registry, maxOperatorShare: 0.5 }));
});

test("ambiguity fails closed", () => {
  const registry = createValidatorRegistry({ genesisValidators: ["v1"], activationHeight: 0 });
  registerOperatorIdentity(registry, { operatorKey: "op-a", identity: "v1" });
  assert.throws(
    () => registerOperatorIdentity(registry, { operatorKey: "op-b", identity: "v1" }),
    (e) => e.code === "IDENTITY_OPERATOR_AMBIGUOUS",
  );

  const stakes = new Map([["unknown", 1]]);
  const config = { consensus: { validatorRegistry: { enabled: true } } };
  assert.throws(
    () => validateValidatorSet({ stakes, config, registry }),
    (e) => e.code === "IDENTITY_NOT_IN_GENESIS_SET",
  );
});
