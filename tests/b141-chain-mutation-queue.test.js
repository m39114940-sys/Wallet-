import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainNode } from "../node/chain-node.js";

test("a failed chain mutation does not stall later mutations", async () => {
  const node = { chainMutation: Promise.reject(new Error("boom")) };
  const withChainMutation = ChainNode.prototype.withChainMutation.bind(node);

  const first = withChainMutation(async () => {
    throw new Error("first failed");
  });
  await assert.rejects(first, /first failed/);

  const second = withChainMutation(async () => "second ok");
  assert.equal(await second, "second ok");
});
