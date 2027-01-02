import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";
import { ChainNode } from "../node/chain-node.js";
import { HybridTransportError } from "../node/hybrid-mining-transport.js";

test("B142: explicit requireEncryption fails closed without hybrid transport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b142-fe-"));
  try {
    const { genesis } = await initNetwork(join(dir, "net"), "b142-fe", []);
    const nodeA = new ChainNode({ dataDir: join(dir, "a"), genesis, requireEncryption: true });
    const nodeB = new ChainNode({ dataDir: join(dir, "b"), genesis, requireEncryption: true });
    await nodeA.init(); await nodeB.init();
    const urlB = "https://127.0.0.1:0";
    nodeA.addPeer(urlB);
    await assert.rejects(() => nodeA.post(urlB, "/tx", { hello: 1 }), (e) => e instanceof HybridTransportError && e.code === "HYBRID_TRANSPORT_REQUIRED");
    await nodeA.close(); await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});