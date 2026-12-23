import { test } from "node:test";
import assert from "node:assert/strict";
import { MetricsRegistry, nodeMetrics } from "../node/metrics.js";

test("render prometheus text", () => {
  const r = new MetricsRegistry();
  r.setGauge("foo", 42);
  r.incCounter("bar", 3);
  const out = r.render();
  assert.match(out, /# TYPE foo gauge/);
  assert.match(out, /foo 42/);
  assert.match(out, /bar_total 3/);
});

test("nodeMetrics from node", () => {
  const fakeNode = { tip: { height: 5, timestamp: Date.now() - 1000 }, evmMempool: { size: 2 }, peers: new Set([1,2]), round: 3, admissionErrors: 1 };
  const r = nodeMetrics(fakeNode);
  const out = r.render();
  assert.match(out, /snn_block_height 5/);
  assert.match(out, /snn_mempool_size 2/);
});
