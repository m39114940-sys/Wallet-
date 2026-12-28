import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey } from "../../node/tools.js";
import { signText } from "../../chain/crypto.js";
import {
  OWNER_OPERATION_TYPES,
  OwnerKeyRegistry,
  OwnerReplayGuard,
  verifyOwnerThreshold,
  ownerConsensusMessage,
} from "../../node/owner-key-consensus.js";

async function makeKey() {
  const k = await generateValidatorKey();
  return { ...k, id: k.publicKey };
}

test("owner consensus: single signature is rejected", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const input = { operationType: OWNER_OPERATION_TYPES.CHECKPOINT, chainId: "c", height: 10, blockHash: "a".repeat(64) };
  const sig = await signText(keys[0].privateKeyDer, ownerConsensusMessage(input));
  await assert.rejects(
    verifyOwnerThreshold(input, [{ keyId: keys[0].id, signature: sig }], registry),
    (e) => e.code === "OWNER_THRESHOLD_NOT_MET"
  );
});

test("owner consensus: insufficient threshold is rejected", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 3, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const input = { operationType: OWNER_OPERATION_TYPES.BLOCK, chainId: "c", height: 11, blockHash: "b".repeat(64) };
  const sigs = [];
  for (let i = 0; i < 2; i++) {
    sigs.push({ keyId: keys[i].id, signature: await signText(keys[i].privateKeyDer, ownerConsensusMessage(input)) });
  }
  await assert.rejects(
    verifyOwnerThreshold(input, sigs, registry),
    (e) => e.code === "OWNER_THRESHOLD_NOT_MET"
  );
});

test("owner consensus: replay is rejected", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const input = { operationType: OWNER_OPERATION_TYPES.CONSENSUS_CHANGE, chainId: "c", height: 12, blockHash: "c".repeat(64) };
  const guard = new OwnerReplayGuard();
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage(input)) });
  }
  await verifyOwnerThreshold(input, sigs, registry, { replayGuard: guard });
  await assert.rejects(
    verifyOwnerThreshold(input, sigs, registry, { replayGuard: guard }),
    (e) => e.code === "OWNER_THRESHOLD_NOT_MET"
  );
});

test("owner consensus: old and revoked keys are rejected", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k, i) => ({ id: k.id, publicKey: k.publicKey, validUntil: i === 0 ? Date.now() - 1000 : Date.now() + 100000 })) });
  registry.revokeKey(keys[1].id);
  const input = { operationType: OWNER_OPERATION_TYPES.CHECKPOINT, chainId: "c", height: 13, blockHash: "d".repeat(64) };
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage(input)) });
  }
  await assert.rejects(
    verifyOwnerThreshold(input, sigs, registry),
    (e) => e.code === "OWNER_THRESHOLD_NOT_MET"
  );
});

test("owner consensus: valid threshold succeeds", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const input = { operationType: OWNER_OPERATION_TYPES.BLOCK, chainId: "c", height: 14, blockHash: "e".repeat(64) };
  const sigs = [];
  for (let i = 0; i < 2; i++) {
    sigs.push({ keyId: keys[i].id, signerId: keys[i].id, signature: await signText(keys[i].privateKeyDer, ownerConsensusMessage(input)) });
  }
  const result = await verifyOwnerThreshold(input, sigs, registry);
  assert.equal(result.ok, true);
  assert.equal(result.validCount, 2);
});
