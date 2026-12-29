// B65 regression: the owner threshold must count distinct signing keys, never
// caller-supplied signerId labels. Before the fix, one owner key could satisfy a
// 2-of-3 threshold by submitting the same (keyId, signature) twice under two
// different signerId labels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey } from "../../node/tools.js";
import { signText } from "../../chain/crypto.js";
import {
  OwnerKeyRegistry,
  OwnerReplayGuard,
  verifyOwnerThreshold,
  ownerConsensusMessage,
} from "../../node/owner-key-consensus.js";

async function makeKey() {
  const k = await generateValidatorKey();
  return { ...k, id: k.publicKey };
}

test("owner consensus: one key cannot fill a 2-of-3 threshold via signerId labels", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({
    threshold: 2,
    keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })),
  });
  const input = { operationType: "CHECKPOINT", chainId: "c", height: 10, blockHash: "a".repeat(64) };
  const sig = await signText(keys[0].privateKeyDer, ownerConsensusMessage(input));
  const forged = [
    { keyId: keys[0].id, signerId: "label-A", signature: sig },
    { keyId: keys[0].id, signerId: "label-B", signature: sig },
  ];
  await assert.rejects(
    verifyOwnerThreshold(input, forged, registry, { consensusTime: Date.now() }),
    (e) => e.code === "OWNER_DUPLICATE_SIGNER",
  );
});

test("owner consensus: replay guard is keyed by signing key, not signerId label", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({
    threshold: 2,
    keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })),
  });
  const input = { operationType: "BLOCK", chainId: "c", height: 11, blockHash: "b".repeat(64) };
  const guard = new OwnerReplayGuard();
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage(input)) });
  }
  await verifyOwnerThreshold(input, sigs, registry, { replayGuard: guard, consensusTime: Date.now() });
  // A replay that keeps the same keyId but changes the signerId label must still be caught.
  const replay = sigs.map((s) => ({ ...s, signerId: "relabeled" }));
  await assert.rejects(
    verifyOwnerThreshold(input, replay, registry, { replayGuard: guard, consensusTime: Date.now() }),
    (e) => e.code === "OWNER_REPLAY_DETECTED",
  );
});
