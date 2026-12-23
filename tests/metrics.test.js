import { test } from "node:test";
import assert from "node:assert/strict";
import { MetricsRegistry, nodeMetrics, renderMetrics } from "../node/metrics.js";

function fakeNode(overrides = {}) {
  return {
    tip: { height: 5, hash: "aa", timestamp: Date.now() - 1500 },
    status: () => ({
      height: 5,
      tipHash: "aa",
      round: 3,
      peers: ["a", "b"],
      mempool: 2,
      mempoolBytes: 200,
      mempoolBytesLimit: 4096,
      evmMempool: 1,
      evidence: 4,
      lifecycleState: "RUNNING",
      activationLevel: 2,
      ...overrides,
    }),
    healthSnapshot: () => ({ ok: true, errorCount: 0 }),
  };
}

test("renders one TYPE line per metric and escaped labels", () => {
  const registry = new MetricsRegistry();
  registry.setGauge("snn_test", 1, { peer: 'a"b' }, "Test gauge.");
  registry.setGauge("snn_test", 2, { peer: "c" });
  const text = registry.render();
  assert.equal(text.match(/# TYPE snn_test gauge/g).length, 1);
  assert.match(text, /# HELP snn_test Test gauge\./);
  assert.match(text, /snn_test\{peer="a\\"b"\} 1/);
  assert.match(text, /snn_test\{peer="c"\} 2/);
});

test("rejects invalid names and non-finite values", () => {
  const registry = new MetricsRegistry();
  assert.throws(() => registry.setGauge("bad name", 1));
  assert.throws(() => registry.setGauge("snn_ok", Number.NaN));
});

test("nodeMetrics reads the node status and health snapshot", () => {
  const text = renderMetrics(fakeNode());
  assert.match(text, /snn_block_height 5/);
  assert.match(text, /snn_mempool_transactions 2/);
  assert.match(text, /snn_peer_count 2/);
  assert.match(text, /snn_lifecycle_running 1/);
  assert.match(text, /snn_health_ok 1/);
  assert.match(text, /snn_last_block_age_seconds [0-9.]+/);
});

test("nodeMetrics counts zero peers and stopped lifecycle", () => {
  const text = renderMetrics(fakeNode({ peers: [], lifecycleState: "STOPPED", round: null }));
  assert.match(text, /snn_peer_count 0/);
  assert.match(text, /snn_lifecycle_running 0/);
  assert.match(text, /snn_consensus_round 0/);
});
