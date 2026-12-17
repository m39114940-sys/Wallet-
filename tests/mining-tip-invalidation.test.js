import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainNode } from "../node/node.js";

test("tip invalidation aborts the active mining signal and rotates for the next round", () => {
  const node = Object.create(ChainNode.prototype);
  node.miningAbortController = new AbortController();
  node.closing = false;
  node.closed = false;
  const staleSignal = node.miningAbortController.signal;

  node.invalidateMiningWork();

  assert.equal(staleSignal.aborted, true);
  assert.notEqual(node.miningAbortController.signal, staleSignal);
  assert.equal(node.miningAbortController.signal.aborted, false);
});

test("tip invalidation does not create a fresh controller while the node is closing", () => {
  const node = Object.create(ChainNode.prototype);
  node.miningAbortController = new AbortController();
  node.closing = true;
  node.closed = false;
  const controller = node.miningAbortController;

  node.invalidateMiningWork();

  assert.equal(controller.signal.aborted, true);
  assert.equal(node.miningAbortController, controller);
});
