import test from "node:test";
import assert from "node:assert/strict";
import { capWeights, hasQuorum } from "../chain/weights.js";

test("four of eight equal-weight validators cannot finalize alone", () => {
  const total = 8n;
  assert.equal(hasQuorum(4n, total), false);
  assert.equal(hasQuorum(5n, total), false);
  assert.equal(hasQuorum(6n, total), true);
});

test("a four-fixed plus four-community split still needs cross-group votes", () => {
  const fixedOnly = 4n;
  const communityOnly = 4n;
  assert.equal(hasQuorum(fixedOnly, fixedOnly + communityOnly), false);
  assert.equal(hasQuorum(communityOnly, fixedOnly + communityOnly), false);
  // Two members from the opposite group joining a four-member bloc is enough.
  assert.equal(hasQuorum(6n, 8n), true);
});

test("the default ten-percent per-validator cap is infeasible for exactly eight validators", () => {
  const stakes = new Map(Array.from({ length: 8 }, (_, index) => [
    "validator-" + index,
    100n,
  ]));
  assert.throws(
    () => capWeights(stakes, 1000n),
    /عدد المدققين لا يكفي/,
  );
});

test("ten equal-weight validators satisfy the default ten-percent cap", () => {
  const stakes = new Map(Array.from({ length: 10 }, (_, index) => [
    "validator-" + index,
    100n,
  ]));
  const weights = capWeights(stakes, 1000n);
  assert.equal(weights.size, 10);
  for (const weight of weights.values()) assert.equal(weight, 100n);
});
