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
  const dir = mkdtempSync(join(tmpdir(), "snn-b114-lock-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("B114: a conflicting peer chain still halts the node (fail-closed) in the sync path", async () => {
  const chainId = "snn-b114-lock-failclosed";
  const alice = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address]);
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const block = await node.assemble([]);
      const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
      const conflict = new Error("conflicting lock");
      conflict.code = "CONSENSUS_LOCK_CONFLICT";
      node.consensusSafety = {
        assertCanCommitChain() {
          throw conflict;
        },
      };
      const baseTip = node.tip;
      await assert.rejects(
        node.adoptSyncedChain([...node.blocks, block], next, baseTip),
        { code: "CONSENSUS_LOCK_CONFLICT" },
      );
      assert.notEqual(node.storageFault, null, "validator enters fail-stop state");
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});

test("B114: an orphaned durable lock is recovered at startup without halting and without overwriting a locked block", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "b114-orphan-recovery", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const lockedHash = "a".repeat(64);
    // An orphaned lock carries no verified quorum proof and is absent from the local chain.
    store.setLock(1, 2, { height: 1, hash: lockedHash, txs: [] }, []);

    // Simulate a crash where the local chain advanced past the lock height with a
    // different block: the unverified lock becomes orphaned and must be cleared at startup.
    const replacedChain = [{ hash: "genesis" }, { height: 1, hash: "b".repeat(64) }];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "b114-orphan-recovery", validator: "validator-key" });
    assert.doesNotThrow(() => reopened.load({ chainHeight: 1, blocks: replacedChain }));
    assert.equal(reopened.state.lock, null, "orphaned lock is cleared during startup recovery");
    assert.equal(reopened.state.committedHeight, 0);

    // A legitimate chain that still contains the locked block is not overwritten:
    // the lock survives when its block is present in the local chain.
    const dir2 = mkdtempSync(join(tmpdir(), "snn-b114-lock-2-"));
    try {
      const store2 = new ConsensusSafetyStore({ dataDir: dir2, chainId: "b114-locked-present", validator: "validator-key" });
      store2.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      store2.beginHeight(1);
      store2.setLock(1, 2, { height: 1, hash: lockedHash, txs: [] }, [{ validator: "validator-key", signature: "verified-polka" }]);
      const chainWithLocked = [{ hash: "genesis" }, { height: 1, hash: lockedHash }];
      const reopened2 = new ConsensusSafetyStore({ dataDir: dir2, chainId: "b114-locked-present", validator: "validator-key" });
      assert.doesNotThrow(() => reopened2.load({ chainHeight: 1, blocks: chainWithLocked }));
      assert.equal(reopened2.state.lock.hash, lockedHash, "lock is preserved when its block is present");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});