import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount } from "./helpers.js";
import { createGenesisConfig } from "../chain/core.js";

async function makeGenesis(chainId, allocations) {
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations,
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  return { genesis, validator };
}

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b114-lock-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("B114: temporary consensus lock conflict during sync does not halt the node", async () => {
  const chainId = "snn-b114-lock";
  const alice = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address]);
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const block = await node.assemble([]);
      const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
      node.consensusSafety = {
        assertCanCommitChain() {
          const err = new Error("temporary lock conflict");
          err.code = "CONSENSUS_LOCK_CONFLICT";
          throw err;
        },
      };
      const baseTip = node.tip;
      const result = await node.adoptSyncedChain([...node.blocks, block], next, baseTip);
      assert.equal(result.adopted, false);
      assert.equal(node.tip.height, baseTip.height);
      assert.equal(node.storageFault, null);
      assert.equal(node.closing, false);
      assert.equal(node.closed, false);
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});
