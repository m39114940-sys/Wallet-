import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount } from "./helpers.js";
import { createGenesisConfig } from "../chain/core.js";
import { ConsensusSafetyStore } from "../node/consensus-safety.js";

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
  const dir = mkdtempSync(join(tmpdir(), "snn-b115-chainnode-lock-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("B115: a proven local commit clears a stale lock; restart does not halt and the chain is unchanged", async () => {
  const chainId = "snn-b115-chainnode-restart-lock";
  const alice = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address]);
  await withDir(async (dir) => {
    let committedHash;
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      // Install a stale durable lock at height 1 with a different block than the one
      // that will be committed. The lock carries a quorum proof so it is not orphaned.
      node.consensusSafety.beginHeight(1);
      const lockedHash = "a".repeat(64);
      node.consensusSafety.setLock(1, 0, { height: 1, hash: lockedHash, txs: [] }, [
        { validator: node.validator.publicKey, signature: "polka" },
      ]);

      // Commit a different block at the same height that carries its own finality proof.
      const block = await node.assemble([]);
      const sig = await signText(validator.privateKeyDer, voteMessage(chainId, "precommit", block.height, 1, block.hash));
      block.certificate = { round: 1, signatures: [{ validator: node.validator.publicKey, signature: sig }] };
      const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
      committedHash = block.hash;
      await node.commitBlock(block, next);

      assert.equal(node.consensusSafety.state.lock, null, "the stale lock is cleared by the proven commit");
      assert.equal(node.tip.height, 1);
      assert.equal(node.tip.hash, committedHash);

      node.stop();
      await node.close().catch(() => {});
    } finally {
      try { node.stop(); } catch {}
      await node.close().catch(() => {});
    }

    // Restart from the same data directory.
    const node2 = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node2.init();
      assert.equal(node2.storageFault, null, "no halt after restart");
      assert.equal(node2.tip.height, 1, "chain height preserved");
      assert.equal(node2.tip.hash, committedHash, "local chain unchanged after restart");
      assert.equal(node2.consensusSafety.state.lock, null, "lock stays cleared after restart");
    } finally {
      node2.stop();
      await node2.close().catch(() => {});
    }
  });
});