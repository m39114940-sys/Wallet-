import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { handleRpc } from "../../node/jsonrpc.js";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";
import { createHttpServer } from "../../node/chain-node.js";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

test("B111: snn_miningMetrics honors configurable limit", async () => {
  const ht = new HybridPeerTransport({ localKeys: { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(32, 2) }, localSecret: { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) } });
  const node = { hybridTransport: ht, closed: false, lifecycleState: "RUNNING", testnetConfig: { miningMetricsRateLimit: 3 } };
  for (let i = 0; i < 3; i++) {
    const res = await handleRpc(node, { jsonrpc: "2.0", method: "snn_miningMetrics", params: [], id: i });
    assert.ok(res.result, "normal request must pass");
  }
  const limited = await handleRpc(node, { jsonrpc: "2.0", method: "snn_miningMetrics", params: [], id: 99 });
  assert.ok(limited.error, "excess request must be rejected");
  assert.equal(limited.error.data.reason, "MINING_METRICS_RATE_LIMITED");
  assert.equal(node.closed, false, "node must stay alive after pressure");
});

test("B111: P2P transport returns 429 under pressure and stays alive", async () => {
  const limits = {
    maxPerPeerRatePerSec: 1,
    maxPerPeerBurst: 1,
    maxRateBuckets: 100,
    maxPerPubkeyRatePerSec: 100,
    maxPerPubkeyBurst: 100,
    maxPerConnectionRatePerSec: 100,
    maxPerConnectionBurst: 100,
    maxConnectionsPerPeer: 100,
    maxConnectionsGlobal: 100,
    maxOutstandingRequestsPerPeer: 100,
    maxOutstandingRequestsTotal: 100,
    maxConcurrentRequests: 100,
    maxQueueLength: 100,
    maxMessageBytes: 1000000,
  };
  const node = { log: () => {}, status: () => ({ height: 0 }), p2pAbuseLimits: limits, closed: false };
  const server = createHttpServer(node, null, limits);
  const port = await freePort();
  await new Promise((resolve, reject) => {
    server.listen(port, "127.0.0.1", () => resolve());
    server.on("error", reject);
  });
  let saw429 = false;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/status`);
    if (res.status === 429) saw429 = true;
  }
  assert.ok(saw429, "expected 429 under pressure");
  assert.equal(node.closed, false, "node must stay alive after pressure");
  await new Promise((resolve) => server.close(resolve));
});
