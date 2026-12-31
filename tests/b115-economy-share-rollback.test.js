import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";

const PUB = "pubkey-B115";
test("B115: share-batch rollback leaves no financial trace and reconcile preserves sum after reorg", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b115-econ-"));
  const p = join(dir, "claims.jsonl");
  const identity = identityFromPublicKey(PUB);
  const verify = () => true;
  const chain = [{ height: 1, hash: "old" }, { height: 2, hash: "new" }];
  const store = new RewardClaimStore({ filePath: p });
  await store.recordClaim({ identity, height: 1, blockHash: "old", publicKey: PUB, signature: "sig:old", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  await store.recordClaim({ identity, height: 2, blockHash: "new", publicKey: PUB, signature: "sig:new", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  assert.equal(store.claims.size, 2);

  // Reorg keeps only height 2: removed claim is gone.
  const r = store.reconcileChain([{ height: 2, hash: "new" }]);
  assert.equal(r.removed, 1);
  assert.equal(store.claims.size, 1);
  assert.ok(store.claims.has(`${identity}:2:new`));
  assert.ok(!store.claims.has(`${identity}:1:old`));

  // Reload from disk: sum preserved.
  const store2 = new RewardClaimStore({ filePath: p });
  assert.equal(store2.claims.size, 1);
  assert.ok(store2.claims.has(`${identity}:2:new`));
  rmSync(dir, { recursive: true, force: true });
});

test("B115: rollback of empty canonical chain clears all claims", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b115-econ2-"));
  const p = join(dir, "claims.jsonl");
  const identity = identityFromPublicKey(PUB);
  const verify = () => true;
  const chain = [{ height: 1, hash: "h1" }];
  const store = new RewardClaimStore({ filePath: p });
  await store.recordClaim({ identity, height: 1, blockHash: "h1", publicKey: PUB, signature: "sig:h1", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  const r = store.reconcileChain([]);
  assert.equal(r.removed, 1);
  assert.equal(store.claims.size, 0);
  rmSync(dir, { recursive: true, force: true });
});