import { test } from "node:test";
import assert from "node:assert/strict";
import { createHttpServer } from "../node/chain-node.js";

// A minimal node stub: the HTTP layer only needs status() and a place for its guard.
function stubNode() {
  return {
    guard: null,
    miningP2PService: null,
    tip: { height: 1, hash: "1".repeat(64) },
    log: () => {},
    status: () => ({ height: 1, chainId: "flood-test" }),
  };
}

async function withServer(node, abuseOptions, run) {
  const server = createHttpServer(node, null, abuseOptions);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a peer that floods /status is rate limited with 429 and the server keeps serving", async () => {
  await withServer(stubNode(), { maxPerPeerRatePerSec: 1, maxPerPeerBurst: 1 }, async (base) => {
    const statuses = [];
    const codes = [];
    for (let i = 0; i < 20; i++) {
      const response = await fetch(`${base}/status`);
      statuses.push(response.status);
      if (response.status === 429) {
        const body = await response.json();
        codes.push(body.code);
      } else {
        await response.arrayBuffer();
      }
    }
    assert.ok(statuses.includes(200), "the first request inside the burst is served");
    assert.ok(statuses.includes(429), "requests above the burst are refused");
    assert.ok(statuses.every((s) => s === 200 || s === 429), "no request crashes the server");
    assert.ok(codes.length > 0 && codes.every((c) => c === "RATE_LIMITED"), "every refusal names the rate limit");
    // A read timeout or a crash would drop this connection instead of answering.
    const after = await fetch(`${base}/status`);
    assert.equal(after.status, 429);
    await after.arrayBuffer();
  });
});

test("a flood of mining work requests is refused without crashing the server", async () => {
  await withServer(
    stubNode(),
    { maxConcurrentRequests: 2, maxQueueLength: 2, maxConnectionsGlobal: 10, maxOutstandingRequestsPerPeer: 2 },
    async (base) => {
      const statuses = [];
      for (let i = 0; i < 10; i++) {
        try {
          const response = await fetch(`${base}/mining/work`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ message: {} }),
          });
          statuses.push(response.status);
          await response.arrayBuffer();
        } catch {
          statuses.push(0);
        }
      }
      assert.ok(statuses.every((s) => s === 404 || s === 429 || s === 503 || s === 0));
      const alive = await fetch(`${base}/status`);
      assert.equal(alive.status, 200, "the server still answers after the flood");
      await alive.arrayBuffer();
    },
  );
});
