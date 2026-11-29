import { test } from "node:test";
import assert from "node:assert/strict";
import { validateActivations, isActive, ActivationError, KNOWN_RULES } from "../chain/activation.js";

// The real list is empty, so the rule logic is tested with an injected list of example rule names.
const RULES = ["example-rule"];

test("no consensus rules are registered yet", () => {
  assert.deepEqual([...KNOWN_RULES], []);
  assert.equal(Object.isFrozen(KNOWN_RULES), true);
});

test("a rule not named in the configuration is inactive at every height", () => {
  for (const h of [0, 1, 10, 1_000_000]) assert.equal(isActive({}, "example-rule", h, RULES), false);
  assert.equal(isActive({ activations: {} }, "example-rule", 5, RULES), false);
  assert.equal(isActive(null, "example-rule", 5, RULES), false);
});

test("a named rule becomes active exactly at its activation height", () => {
  const config = { activations: { "example-rule": 100 } };
  assert.equal(isActive(config, "example-rule", 99, RULES), false);
  assert.equal(isActive(config, "example-rule", 100, RULES), true);
  assert.equal(isActive(config, "example-rule", 101, RULES), true);
});

test("an unknown rule is refused, never silently inactive", () => {
  assert.throws(() => isActive({}, "other", 1, RULES), (e) => e instanceof ActivationError && e.code === "UNKNOWN_RULE");
  assert.throws(() => validateActivations({ other: 5 }, RULES), (e) => e.code === "UNKNOWN_RULE");
});

test("configuration heights must be non-negative safe integers", () => {
  for (const bad of [-1, 1.5, "10", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateActivations({ "example-rule": bad }, RULES), (e) => e.code === "BAD_HEIGHT", String(bad));
  }
});

test("activations must be an object", () => {
  for (const bad of [null, [], "x", 3]) {
    assert.throws(() => validateActivations(bad, RULES), (e) => e.code === "BAD_ACTIVATIONS", JSON.stringify(bad));
  }
  assert.deepEqual(validateActivations(undefined, RULES), {});
});
