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
  const dir = mkdtempSync(join(tmpdir(), "snn-b115-lock-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("B115: a conflicting peer chain still halts the node (fail-closed) in the sync path", async () => {
  const chainId = "snn-b115-lock-failclosed";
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

test("B115: a stale lock replaced by a proven local block recovers without halt and without overwriting the locked block", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "b115-stale-proof", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const lockedHash = "a".repeat(64);
    const provenHash = "b".repeat(64);
    // Lock carries a (losing) proposal proof, so it is NOT an orphan by the old rule.
    store.setLock(1, 2, { height: 1, hash: lockedHash, txs: [] }, [{ validator: "validator-key", signature: "polka" }]);

    // Local chain replaced the locked block with a block carrying its own finality proof.
    const replacedChain = [{ hash: "genesis" }, { height: 1, hash: provenHash, certificate: { quorum: true } }];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "b115-stale-proof", validator: "validator-key" });
    assert.doesNotThrow(() => reopened.load({ chainHeight: 1, blocks: replacedChain }));
    assert.equal(reopened.state.lock, null, "stale proven lock is cleared during startup recovery");
    // The locked block hash must not have overwritten the proven local block.
    assert.equal(replacedChain[1].hash, provenHash);

    // A lock present in the local chain survives.
    const dir2 = mkdtempSync(join(tmpdir(), "snn-b115-lock-2-"));
    try {
      const store2 = new ConsensusSafetyStore({ dataDir: dir2, chainId: "b115-locked-present", validator: "validator-key" });
      store2.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      store2.beginHeight(1);
      store2.setLock(1, 2, { height: 1, hash: lockedHash, txs: [] }, [{ validator: "validator-key", signature: "verified-polka" }]);
      const chainWithLocked = [{ hash: "genesis" }, { height: 1, hash: lockedHash }];
      const reopened2 = new ConsensusSafetyStore({ dataDir: dir2, chainId: "b115-locked-present", validator: "validator-key" });
      assert.doesNotThrow(() => reopened2.load({ chainHeight: 1, blocks: chainWithLocked }));
      assert.equal(reopened2.state.lock.hash, lockedHash, "lock is preserved when its block is present");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

test("B115: an orphaned lock (no proof, absent) still recovers", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "b115-orphan", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const lockedHash = "c".repeat(64);
    store.setLock(1, 2, { height: 1, hash: lockedHash, txs: [] }, []);
    const replacedChain = [{ hash: "genesis" }, { height: 1, hash: "d".repeat(64) }];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "b115-orphan", validator: "validator-key" });
    assert.doesNotThrow(() => reopened.load({ chainHeight: 1, blocks: replacedChain }));
    assert.equal(reopened.state.lock, null);
  });
});

