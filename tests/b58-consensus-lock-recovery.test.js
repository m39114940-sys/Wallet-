import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsensusSafetyStore } from "../node/consensus-safety.js";

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b58-lock-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const POLKA = [{ validator: "validator-key", signature: "verified-polka" }];

test("B58 positive: a finalized peer chain above the lock height with proof is accepted", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "b58-positive", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.setLock(1, 2, { height: 1, hash: A, txs: [] }, POLKA);

    const proven = [
      { hash: "genesis" },
      { height: 1, hash: B, certificate: { round: 0, signatures: [{ validator: "validator-key", signature: "sig" }] } },
      { height: 2, hash: C },
    ];
    assert.doesNotThrow(() => store.assertCanCommitChain(proven));
    store.markCommitted(2, C, proven);
    assert.equal(store.state.committedHeight, 2);
    assert.equal(store.state.committedHash, C);
    assert.equal(store.state.lock, null, "the lock is cleared only after adopting the proven chain");
  });
});

test("B58 negative: a conflicting finality certificate at the same height still halts", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "b58-same-height", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.setLock(1, 2, { height: 1, hash: A, txs: [] }, POLKA);

    const conflicting = [
      { hash: "genesis" },
      { height: 1, hash: B, certificate: { round: 0, signatures: [{ validator: "validator-key", signature: "sig" }] } },
    ];
    assert.throws(() => store.assertCanCommitChain(conflicting), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.throws(() => store.markCommitted(1, B, conflicting), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.equal(store.state.lock.hash, A);
  });
});

test("B58 negative: a lock without an overriding proof is not accepted", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "b58-no-proof", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.setLock(1, 2, { height: 1, hash: A, txs: [] }, POLKA);

    const unproven = [
      { hash: "genesis" },
      { height: 1, hash: B },
      { height: 2, hash: C },
    ];
    assert.throws(() => store.assertCanCommitChain(unproven), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.throws(() => store.markCommitted(2, C, unproven), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.equal(store.state.lock.hash, A);
  });
});

test("B58: the lock survives a restart when the peer proof is absent", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "b58-restart", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.setLock(1, 2, { height: 1, hash: A, txs: [] }, POLKA);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "b58-restart", validator: "validator-key" });
    const unproven = [
      { hash: "genesis" },
      { height: 1, hash: B },
      { height: 2, hash: C },
    ];
    assert.throws(() => reopened.load({ chainHeight: 2, blocks: unproven }), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.equal(reopened.state, null);

    const reopened2 = new ConsensusSafetyStore({ dataDir: dir, chainId: "b58-restart", validator: "validator-key" });
    const proven = [
      { hash: "genesis" },
      { height: 1, hash: B, certificate: { round: 0, signatures: [{ validator: "validator-key", signature: "sig" }] } },
      { height: 2, hash: C },
    ];
    assert.doesNotThrow(() => reopened2.load({ chainHeight: 2, blocks: proven }));
    assert.equal(reopened2.state.lock.hash, A, "startup does not silently drop the prior lock");
  });
});
