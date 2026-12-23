import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetricsEndpoint } from "../node/metrics-endpoint.js";

function fakeNode() {
  return {
    status: () => ({
      height: 5, mempool: 2, mempoolBytes: 200, mempoolBytesLimit: 4096,
      evmMempool: 1, peers: ["a", "b"], round: 3, evidence: 4,
      activationLevel: 2, lifecycleState: "RUNNING",
    }),
    healthSnapshot: () => ({ ok: true, errorCount: 0 }),
    tip: { height: 5, timestamp: Date.now() - 1500 },
  };
}

test("metrics endpoint returns 200 with rendered metrics", async () => {
  const token = "secret-token";
  const node = fakeNode();
  const endpoint = await createMetricsEndpoint({ node, token, host: "127.0.0.1", port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/metrics`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /snn_block_height 5/);
    assert.match(text, /snn_peer_count 2/);
  } finally {
    await endpoint.close();
  }
});

test("metrics endpoint returns 401 without a token", async () => {
  const token = "secret-token";
  const endpoint = await createMetricsEndpoint({ node: fakeNode(), token, host: "127.0.0.1", port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/metrics`);
    assert.equal(res.status, 401);
    assert.equal(await res.text(), "");
  } finally {
    await endpoint.close();
  }
});

test("metrics endpoint returns 401 with a wrong token", async () => {
  const token = "secret-token";
  const endpoint = await createMetricsEndpoint({ node: fakeNode(), token, host: "127.0.0.1", port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/metrics`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(res.status, 401);
    assert.equal(await res.text(), "");
  } finally {
    await endpoint.close();
  }
});

test("metrics endpoint returns 404 for another path", async () => {
  const token = "secret-token";
  const endpoint = await createMetricsEndpoint({ node: fakeNode(), token, host: "127.0.0.1", port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/other`);
    assert.equal(res.status, 404);
  } finally {
    await endpoint.close();
  }
});

test("metrics endpoint refuses a non-loopback bind", () => {
  assert.throws(() => createMetricsEndpoint({ node: fakeNode(), token: "t", host: "0.0.0.0", port: 0 }));
});
