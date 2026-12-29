import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../../node/chain-node.js";
import { handleRpc } from "../../node/jsonrpc.js";
import { createGenesisConfig } from "../../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../../node/tools.js";

async function makeServer() {
  const dir = mkdtempSync(join(tmpdir(), "b69-rpc-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId: "b69-rpc", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { dir, node, server, port: server.address().port };
}

test("B69 rpc: oversized body returns 413", async () => {
  const ctx = await makeServer();
  try {
    const big = "x".repeat(1_100_000);
    const res = await fetch(`http://127.0.0.1:${ctx.port}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: big });
    assert.equal(res.status, 413);
  } finally {
    await new Promise((r) => ctx.server.close(r));
    await ctx.node.close().catch(() => {});
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test("B69 rpc: oversized batch rejected", () => {
  const node = { genesis: { stateRootV1: true }, tip: { height: 0 } };
  const batch = Array.from({ length: 101 }, () => ({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 }));
  const res = handleRpc(node, batch);
  assert.ok(Array.isArray(res));
  assert.ok(res[0] && res[0].error);
});

test("B69 rpc: deeply nested payload rejected", async () => {
  const ctx = await makeServer();
  try {
    let s = "1";
    for (let i = 0; i < 64; i++) s = "[" + s + "]";
    const res = await fetch(`http://127.0.0.1:${ctx.port}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: s });
    assert.ok(res.status === 400 || res.status === 413);
  } finally {
    await new Promise((r) => ctx.server.close(r));
    await ctx.node.close().catch(() => {});
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});
