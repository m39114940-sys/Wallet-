import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

test("B120 startup sync is bounded when a peer is unreachable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b120sync-"));
  try {
    const keys = [await generateValidatorKey()];
    const genesis = createGenesisConfig({ chainId: "b120-sync", timestamp: 1700000000000, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60) });
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    node.addPeer("https://127.0.0.1:1");
    const started = Date.now();
    await node.syncFromPeers({ maxDurationMs: 200 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `sync took ${elapsed}ms`);
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});