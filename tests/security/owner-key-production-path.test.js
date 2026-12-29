import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey } from "../../node/tools.js";
import { signText } from "../../chain/crypto.js";
import { ConsensusEconomicsIntegration } from "../../node/stage5-integration.js";
import { OwnerKeyRegistry, OwnerReplayGuard } from "../../node/owner-key-consensus.js";
import { ownerConsensusMessage } from "../../node/owner-key-consensus.js";

async function makeKey() {
  const k = await generateValidatorKey();
  return { ...k, id: k.publicKey };
}

function makeIntegration() {
  return new ConsensusEconomicsIntegration({ enabled: true, featureFlags: { consensusFinality: true }, dataDir: null });
}

test("owner production path: disabled finality is rejected", async () => {
  const integ = new ConsensusEconomicsIntegration({ enabled: true, featureFlags: { consensusFinality: false }, dataDir: null });
  await assert.rejects(integ.recordOwnerCheckpoint({ height: 1, hash: "a".repeat(64), round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now() }, {}), (e) => e.code === "CONSENSUS_FINALITY_DISABLED");
});

test("owner production path: missing authorization is rejected", async () => {
  const integ = makeIntegration();
  await assert.rejects(integ.recordOwnerCheckpoint({ height: 1, hash: "a".repeat(64), round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now() }, {}), (e) => e.code === "OWNER_AUTHORIZATION_MISSING");
});

test("owner production path: no signatures rejected", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const integ = makeIntegration();
  await assert.rejects(integ.recordOwnerCheckpoint({ height: 1, hash: "b".repeat(64), round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now() }, { ownerSignatures: [], ownerRegistry: registry }), (e) => e.code === "OWNER_AUTHORIZATION_MISSING" || e.code === "OWNER_THRESHOLD_NOT_MET");
});

test("owner production path: one of three rejected", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 3, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const integ = makeIntegration();
  const hash = "c".repeat(64);
  const sigs = [{ keyId: keys[0].id, signerId: keys[0].id, signature: await signText(keys[0].privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-testnet", height: 2, blockHash: hash })) }];
  await assert.rejects(integ.recordOwnerCheckpoint({ height: 2, hash, round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(), chainId: "snn-testnet" }, { ownerOperationType: "CHECKPOINT", ownerChainId: "snn-testnet", ownerSignatures: sigs, ownerRegistry: registry }), (e) => e.code === "OWNER_THRESHOLD_NOT_MET");
});

test("owner production path: two valid accepted and recorded", async () => {
  const keys = [await makeKey(), await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const integ = makeIntegration();
  const hash = "d".repeat(64);
  const sigs = [];
  for (let i = 0; i < 2; i++) {
    sigs.push({ keyId: keys[i].id, signerId: keys[i].id, signature: await signText(keys[i].privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-testnet", height: 1, blockHash: hash })) });
  }
  const entry = await integ.recordOwnerCheckpoint({ height: 1, hash, round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(), chainId: "snn-testnet" }, { ownerOperationType: "CHECKPOINT", ownerChainId: "snn-testnet", ownerSignatures: sigs, ownerRegistry: registry });
  assert.equal(entry.height, 1);
  assert.equal(integ.finality.finalizedHeight, 1);
});

test("owner production path: replay rejected and no state change", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const guard = new OwnerReplayGuard();
  const integ = makeIntegration();
  const hash = "e".repeat(64);
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "CONSENSUS_CHANGE", chainId: "snn-testnet", height: 4, blockHash: hash })) });
  }
  const auth = { ownerOperationType: "CONSENSUS_CHANGE", ownerChainId: "snn-testnet", ownerSignatures: sigs, ownerRegistry: registry, ownerReplayGuard: guard };
  const block = { height: 4, hash, round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(), chainId: "snn-testnet" };
  await integ.recordOwnerCheckpoint(block, auth);
  const before = integ.finality.finalizedHeight;
  await assert.rejects(integ.recordOwnerCheckpoint(block, auth), (e) => e.code === "OWNER_REPLAY_DETECTED");
  assert.equal(integ.finality.finalizedHeight, before);
});

test("owner production path: revoked key rejected", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  registry.revokeKey(keys[0].id);
  const integ = makeIntegration();
  const hash = "f".repeat(64);
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-testnet", height: 5, blockHash: hash })) });
  }
  await assert.rejects(integ.recordOwnerCheckpoint({ height: 5, hash, round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(), chainId: "snn-testnet" }, { ownerOperationType: "CHECKPOINT", ownerChainId: "snn-testnet", ownerSignatures: sigs, ownerRegistry: registry }), (e) => e.code === "OWNER_KEY_REVOKED");
});

test("owner production path: domain mismatch rejected", async () => {
  const keys = [await makeKey(), await makeKey()];
  const registry = new OwnerKeyRegistry({ threshold: 2, keys: keys.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  const integ = makeIntegration();
  const hash = "9".repeat(64);
  // Sign as BLOCK but submit as CHECKPOINT.
  const sigs = [];
  for (const k of keys) {
    sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "BLOCK", chainId: "snn-testnet", height: 6, blockHash: hash })) });
  }
  await assert.rejects(integ.recordOwnerCheckpoint({ height: 6, hash, round: 0, power: 1n, total: 1n, certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(), chainId: "snn-testnet" }, { ownerOperationType: "CHECKPOINT", ownerChainId: "snn-testnet", ownerSignatures: sigs, ownerRegistry: registry }), (e) => e.code === "OWNER_SIGNATURE_INVALID");
});