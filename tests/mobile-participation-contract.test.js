import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createMobileChallenge, mobileResponseMessage, mobileWitnessMessage, verifyMobileResponse,
} from "../node/mobile-participation-contract.js";

const chainId = "snn-mobile-testnet";
const peers = ["peer-a", "peer-b", "peer-c", "peer-d"];
const now = 1_800_000_000_000;
const nonce = "ab".repeat(32);
function challenge(overrides = {}) {
  return createMobileChallenge({
    chainId, epoch: 9, issuedAt: now - 1000, expiresAt: now + 30_000,
    sampledPeerIds: peers, selectionSeed: "cd".repeat(32), nonce, ...overrides,
  });
}
function responseFor(ch) {
  const nodeId = "mobile-node-1";
  const witnessIds = peers.slice(0, 3);
  const witnesses = witnessIds.map((peerId) => ({
    peerId, signature: `sig:${mobileWitnessMessage({ challengeId: ch.challengeId, nodeId, peerId })}`,
  }));
  const message = mobileResponseMessage({
    challengeId: ch.challengeId, chainId, epoch: ch.epoch, nodeId, witnessIds,
  });
  return { challengeId: ch.challengeId, chainId, epoch: ch.epoch, nodeId, witnesses, signature: `sig:${message}` };
}
const verifySignature = async (_publicKey, message, signature) => signature === `sig:${message}`;
function verify(ch, response, overrides = {}) {
  return verifyMobileResponse({
    challenge: ch, response, now, expectedChainId: chainId, minimumStake: 10n,
    stakeOf: async () => 10n, verifySignature, verifyPeerSelection: async () => true, ...overrides,
  });
}

test("creates bounded challenge with canonical tamper-evident ID", () => {
  const ch = challenge();
  assert.match(ch.challengeId, /^[0-9a-f]{64}$/);
  assert.deepEqual(ch.sampledPeerIds, [...peers].sort());
  assert.throws(() => challenge({ sampledPeerIds: ["same", "same", "other"] }), { code: "MPM_BAD_CHALLENGE" });
  assert.throws(() => challenge({ expiresAt: now + 120_001 }), { code: "MPM_BAD_CHALLENGE" });
});
test("accepts valid response with two-thirds witness quorum and sufficient stake", async () => {
  const result = await verify(challenge(), responseFor(challenge()));
  assert.equal(result.accepted, true);
  assert.equal(result.verifiedWitnesses, 3);
  assert.equal(result.requiredWitnesses, 3);
  assert.equal(result.replayProtection, "local-verifier-only");
});
test("rejects insufficient independent witnesses", async () => {
  const ch = challenge(); const response = responseFor(ch); response.witnesses.pop();
  await assert.rejects(verify(ch, response), { code: "MPM_WITNESS_QUORUM" });
});
test("rejects duplicate, unselected, or invalid witness signatures", async () => {
  const ch = challenge(); const duplicate = responseFor(ch);
  duplicate.witnesses[1] = { ...duplicate.witnesses[0] };
  await assert.rejects(verify(ch, duplicate), { code: "MPM_BAD_WITNESS" });
  const bad = responseFor(ch); bad.witnesses[0].signature = "forged";
  await assert.rejects(verify(ch, bad), { code: "MPM_BAD_WITNESS_SIGNATURE" });
});
test("rejects altered, wrong-chain, expired, and future challenges", async () => {
  const ch = challenge();
  await assert.rejects(verify({ ...ch, epoch: ch.epoch + 1 }, responseFor(ch)), { code: "MPM_CHALLENGE_INVALID" });
  await assert.rejects(verify(ch, responseFor(ch), { expectedChainId: "other-chain" }), { code: "MPM_CHALLENGE_INVALID" });
  await assert.rejects(verify(ch, responseFor(ch), { now: ch.expiresAt + 1 }), { code: "MPM_CHALLENGE_INVALID" });
  await assert.rejects(verify(ch, responseFor(ch), { now: ch.issuedAt - 1 }), { code: "MPM_CHALLENGE_INVALID" });
});
test("rejects insufficient stake and unavailable stake state", async () => {
  const ch = challenge();
  await assert.rejects(verify(ch, responseFor(ch), { stakeOf: async () => 9n }), { code: "MPM_INSUFFICIENT_STAKE" });
  await assert.rejects(verify(ch, responseFor(ch), { stakeOf: async () => { throw new Error("offline"); } }), { code: "MPM_STAKE_UNAVAILABLE" });
});
test("consumes challenge only after complete signature verification", async () => {
  const ch = challenge(); const seenChallenges = new Set(); const bad = responseFor(ch);
  bad.signature = "forged";
  await assert.rejects(verify(ch, bad, { seenChallenges }), { code: "MPM_BAD_NODE_SIGNATURE" });
  assert.equal(seenChallenges.size, 0);
  const valid = responseFor(ch);
  await verify(ch, valid, { seenChallenges });
  await assert.rejects(verify(ch, valid, { seenChallenges }), { code: "MPM_REPLAY" });
});
test("rejects malformed response and unknown properties", async () => {
  const ch = challenge();
  await assert.rejects(verify(ch, { ...responseFor(ch), extra: true }), { code: "MPM_BAD_INPUT" });
});

test("serializes concurrent verification attempts for the same challenge", async () => {
  const ch = challenge(); const response = responseFor(ch); const seenChallenges = new Set();
  const slowVerify = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return verifySignature(...args);
  };
  const options = { seenChallenges, verifySignature: slowVerify };
  const outcomes = await Promise.allSettled([
    verify(ch, response, options),
    verify(ch, response, options),
  ]);
  assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((item) => item.status === "rejected" && item.reason.code === "MPM_REPLAY").length, 1);
  assert.equal(seenChallenges.size, 1);
});

test("rejects accessor-backed response objects before invoking getters", async () => {
  const ch = challenge();
  const response = responseFor(ch);
  Object.defineProperty(response, "nodeId", { enumerable: true, get() { throw new Error("getter executed"); } });
  await assert.rejects(verify(ch, response), { code: "MPM_BAD_INPUT" });
});

test("rejects a sample that is not selected by the finalized epoch seed", async () => {
  const ch = challenge();
  await assert.rejects(verify(ch, responseFor(ch), {
    verifyPeerSelection: async () => false,
  }), { code: "MPM_BAD_SELECTION" });
});

test("rejects sparse and accessor-backed peer arrays", () => {
  const hostilePeers = ["peer-a", "peer-b", "peer-c"];
  Object.defineProperty(hostilePeers, "1", {
    enumerable: true, configurable: true, get() { throw new Error("array getter executed"); },
  });
  assert.throws(() => createMobileChallenge({
    chainId, epoch: 1, issuedAt: now, expiresAt: now + 1000,
    sampledPeerIds: hostilePeers, selectionSeed: "cd".repeat(32), nonce,
  }), { code: "MPM_BAD_CHALLENGE" });
});

test("rejects a participant identity that is also in its witness sample", async () => {
  const ch = challenge();
  const response = responseFor(ch);
  response.nodeId = peers[0];
  await assert.rejects(verify(ch, response), { code: "MPM_BAD_RESPONSE" });
});
