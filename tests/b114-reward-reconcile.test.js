import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";

const PUB = "pubkey-A";
function makeStore(filePath) {
  const identity = identityFromPublicKey(PUB);
  const verify = () => true;
  return { store: new RewardClaimStore({ filePath }), identity, verify };
}

test("B114: reconcile removes orphan claims and keeps canonical claims", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b114-rc-"));
  const p = join(dir, "claims.jsonl");
  const { store, identity, verify } = makeStore(p);
  const chain = [{ height: 1, hash: "orphan" }, { height: 2, hash: "canonical" }];
  await store.recordClaim({ identity, height: 1, blockHash: "orphan", publicKey: PUB, signature: "sig:orphan", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  await store.recordClaim({ identity, height: 2, blockHash: "canonical", publicKey: PUB, signature: "sig:canonical", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  assert.equal(store.claims.size, 2);
  const result = store.reconcileChain([{ height: 2, hash: "canonical" }]);
  assert.equal(result.removed, 1);
  assert.equal(store.claims.size, 1);
  assert.ok(store.claims.has(`${identity}:2:canonical`));
  assert.ok(!store.claims.has(`${identity}:1:orphan`));
  rmSync(dir, { recursive: true, force: true });
});

test("B114: duplicate claim for same block is rejected", async () => {
  const store = new RewardClaimStore();
  const identity = identityFromPublicKey(PUB);
  const verify = () => true;
  const chain = [{ height: 3, hash: "h3" }];
  await store.recordClaim({ identity, height: 3, blockHash: "h3", publicKey: PUB, signature: "sig:dup", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  await assert.rejects(
    async () => store.recordClaim({ identity, height: 3, blockHash: "h3", publicKey: PUB, signature: "sig:dup2", chainId: null, verifyHybrid: verify, isFinal: true, chain }),
    (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT"
  );
});

test("B114: restart reloads claims and reconcile survives reorg", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b114-rc2-"));
  const p = join(dir, "claims.jsonl");
  const identity = identityFromPublicKey(PUB);
  const verify = () => true;
  const chain = [{ height: 1, hash: "old" }, { height: 2, hash: "new" }];
  let s1 = new RewardClaimStore({ filePath: p });
  await s1.recordClaim({ identity, height: 1, blockHash: "old", publicKey: PUB, signature: "sig:old", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  await s1.recordClaim({ identity, height: 2, blockHash: "new", publicKey: PUB, signature: "sig:new", chainId: null, verifyHybrid: verify, isFinal: true, chain });
  const s2 = new RewardClaimStore({ filePath: p });
  assert.equal(s2.claims.size, 2);
  const r = s2.reconcileChain([{ height: 2, hash: "new" }]);
  assert.equal(r.removed, 1);
  assert.equal(s2.claims.size, 1);
  assert.ok(s2.claims.has(`${identity}:2:new`));
  rmSync(dir, { recursive: true, force: true });
});
