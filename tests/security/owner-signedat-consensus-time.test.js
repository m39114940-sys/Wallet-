// B66 regression: signedAt must not be trusted for revoked/expired owner keys.
// The reference time is consensus time (block time), not a caller-supplied signedAt
// or the node clock. A forged (backdated) signedAt cannot resurrect a revoked key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey } from "../../node/tools.js";
import { signText } from "../../chain/crypto.js";
import {
  OwnerKeyRegistry,
  verifyOwnerThreshold,
  ownerConsensusMessage,
} from "../../node/owner-key-consensus.js";

async function makeKey() {
  const k = await generateValidatorKey();
  return { ...k, id: k.publicKey };
}

test("owner consensus: forged signedAt cannot use a revoked key", async () => {
  const keys = [await makeKey(), await makeKey()];
  const revokedAt = 1000;
  const registry = new OwnerKeyRegistry({
    threshold: 2,
    keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })),
  });
  registry.revokeKey(keys[0].id, revokedAt);
  const input = { operationType: "CHECKPOINT", chainId: "c", height: 20, blockHash: "a".repeat(64) };
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage(input)) });
  }
  // Attacker backdates signedAt to before revocation, but consensus time is after.
  const forged = sigs.map((s) => ({ ...s, signedAt: 500 }));
  await assert.rejects(
    verifyOwnerThreshold(input, forged, registry, { consensusTime: 2000 }),
    (e) => e.code === "OWNER_KEY_REVOKED",
  );
});

test("owner consensus: legitimate signature before revocation is accepted", async () => {
  const keys = [await makeKey(), await makeKey()];
  const revokedAt = 1000;
  const registry = new OwnerKeyRegistry({
    threshold: 2,
    keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })),
  });
  registry.revokeKey(keys[0].id, revokedAt);
  const input = { operationType: "CHECKPOINT", chainId: "c", height: 21, blockHash: "b".repeat(64) };
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage(input)) });
  }
  const result = await verifyOwnerThreshold(input, sigs, registry, { consensusTime: 500 });
  assert.equal(result.ok, true);
  assert.equal(result.validCount, 2);
});

test("owner consensus: missing consensus time is rejected fail-closed", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({
    threshold: 2,
    keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })),
  });
  const input = { operationType: "CHECKPOINT", chainId: "c", height: 22, blockHash: "c".repeat(64) };
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage(input)) });
  }
  await assert.rejects(
    verifyOwnerThreshold(input, sigs, registry),
    (e) => e.code === "OWNER_CONSENSUS_TIME_MISSING",
  );
});
