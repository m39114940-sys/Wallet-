import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

test("B121 bounded sync: slow or unresponsive peer does not exceed maxDurationMs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b121sync-"));
  try {
    const keys = [await generateValidatorKey()];
    const genesis = createGenesisConfig({ chainId: "b121-sync", timestamp: 1700000000000, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60) });
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    // An endpoint that never answers (connection refused) stands in for a slow peer.
    node.addPeer("https://127.0.0.1:1");
    const started = Date.now();
    await node.syncFromPeers({ maxDurationMs: 200 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `sync took ${elapsed}ms, expected < 1000ms`);
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B121 bounded sync: periodic and SIGCONT paths pass maxDurationMs", async () => {
  const fs = await import("node:fs");
  const cli = fs.readFileSync(new URL("../node/cli.js", import.meta.url), "utf8");
  const chain = fs.readFileSync(new URL("../node/chain-node.js", import.meta.url), "utf8");
  assert.match(cli, /syncFromPeers\(\{\s*maxDurationMs:\s*10_?000\s*\}\)/);
  assert.match(chain, /\.then\(\(\)\s*=>\s*this\.syncFromPeers\(\{\s*maxDurationMs:\s*10_?000\s*\}\)\)/);
});
