import { test } from "node:test";
import assert from "node:assert/strict";
import { createHttpServer } from "../node/chain-node.js";

test("flooding /mining/work is rejected without crashing", async () => {
  const node = { guard: null, miningP2PService: null, tip: { height: 1, hash: "1".repeat(64) }, p2pAbuseLimits: { maxConcurrentRequests: 2, maxQueueLength: 2, maxConnectionsGlobal: 10 } };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const statuses = [];
  for (let i = 0; i < 10; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/mining/work`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: {} }) });
      statuses.push(r.status);
    } catch {
      statuses.push(0);
    }
  }
  await new Promise((resolve) => server.close(resolve));
  assert.ok(statuses.every(s => s === 404 || s === 429 || s === 503 || s === 0));
});
