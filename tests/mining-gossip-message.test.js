import { test } from "node:test";
import assert from "node:assert/strict";
import { createNodeIdentity } from "../node/identity.js";
import {
  createMiningGossipMessage,
  verifyMiningGossipMessage,
  MiningGossipReplayCache,
  MINING_GOSSIP_MAX_TTL_MS,
} from "../node/mining-gossip-message.js";

const CHAIN = "snn-gossip-test";
const GENESIS = "ab".repeat(32);
const NOW = 1_800_000_000_000;

async function fixture(overrides = {}) {
  const identity = await createNodeIdentity();
  const message = await createMiningGossipMessage({
    identity,
    chainId: CHAIN,
    genesisHash: GENESIS,
    type: "WORK_ANNOUNCE",
    sequence: 1,
    body: { jobId: "cd".repeat(32), height: 4, target: "ffff" },
    now: NOW,
    ...overrides,
  });
  return { identity, message };
}

test("a signed mining gossip envelope verifies against chain, Genesis, and node identity", async () => {
  const { identity, message } = await fixture();
  const verified = await verifyMiningGossipMessage({
    message,
    expectedChainId: CHAIN,
    expectedGenesisHash: GENESIS,
    expectedSenderNodeId: identity.nodeId,
    now: NOW + 1,
  });
  assert.equal(verified.messageId, message.messageId);
  assert.equal(verified.senderNodeId, identity.nodeId);
  assert.equal(Object.isFrozen(verified), true);
  assert.equal(Object.isFrozen(verified.body), true);
});

test("a changed body cannot pass the signed envelope check", async () => {
  const { message } = await fixture();
  await assert.rejects(
    verifyMiningGossipMessage({
      message: { ...message, body: { ...message.body, target: "1" } },
      expectedChainId: CHAIN,
      expectedGenesisHash: GENESIS,
      now: NOW + 1,
    }),
    { code: "MINING_GOSSIP_BODY_HASH_INVALID" },
  );
});

test("cross-chain, cross-Genesis, and unexpected sender messages are rejected", async () => {
  const { identity, message } = await fixture();
  await assert.rejects(verifyMiningGossipMessage({
    message, expectedChainId: "other", expectedGenesisHash: GENESIS, now: NOW + 1,
  }), { code: "MINING_GOSSIP_WRONG_CHAIN" });
  await assert.rejects(verifyMiningGossipMessage({
    message, expectedChainId: CHAIN, expectedGenesisHash: "ef".repeat(32), now: NOW + 1,
  }), { code: "MINING_GOSSIP_WRONG_CHAIN" });
  await assert.rejects(verifyMiningGossipMessage({
    message, expectedChainId: CHAIN, expectedGenesisHash: GENESIS,
    expectedSenderNodeId: "01".repeat(32), now: NOW + 1,
  }), { code: "MINING_GOSSIP_IDENTITY_INVALID" });
  assert.ok(identity.nodeId);
});

test("expired, overlong, and unsupported messages are refused", async () => {
  const { identity } = await fixture();
  await assert.rejects(verifyMiningGossipMessage({
    message: await createMiningGossipMessage({
      identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_REQUEST",
      sequence: 2, body: {}, now: NOW, ttlMs: 1000,
    }),
    expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1000,
  }), { code: "MINING_GOSSIP_EXPIRED" });
  await assert.rejects(createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_REQUEST",
    sequence: 3, body: {}, now: NOW, ttlMs: MINING_GOSSIP_MAX_TTL_MS + 1,
  }), { code: "MINING_GOSSIP_TIME_INVALID" });
  await assert.rejects(createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "UNSUPPORTED",
    sequence: 4, body: {}, now: NOW,
  }), { code: "MINING_GOSSIP_TYPE_INVALID" });
});

test("getter-backed, sparse, and oversized bodies are rejected without evaluating getters", async () => {
  const { identity } = await fixture();
  let called = false;
  const hostile = Object.defineProperty({}, "job", {
    enumerable: true,
    get() { called = true; return "bad"; },
  });
  await assert.rejects(createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_ANNOUNCE",
    sequence: 5, body: hostile, now: NOW,
  }), { code: "MINING_GOSSIP_BODY_INVALID" });
  assert.equal(called, false);
  const sparse = [];
  sparse.length = 2;
  await assert.rejects(createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_ANNOUNCE",
    sequence: 6, body: { sparse }, now: NOW,
  }), { code: "MINING_GOSSIP_BODY_INVALID" });
  await assert.rejects(createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_ANNOUNCE",
    sequence: 7, body: { blob: "x".repeat(70_000) }, now: NOW,
  }), { code: "MINING_GOSSIP_BODY_INVALID" });
});

test("replay cache accepts a verified message once and rejects duplicate delivery", async () => {
  const { message } = await fixture();
  const verified = await verifyMiningGossipMessage({
    message, expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1,
  });
  const cache = new MiningGossipReplayCache({ maxEntries: 2 });
  assert.equal(cache.accept(verified, { now: NOW + 1 }), true);
  assert.equal(cache.accept(verified, { now: NOW + 2 }), false);
  assert.equal(cache.accept(verified, { now: verified.expiresAt }), false);
});

test("replay cache applies bounded backpressure rather than evicting live replay records", async () => {
  const a = await fixture({ sequence: 8 });
  const b = await fixture({ sequence: 9 });
  const verifiedA = await verifyMiningGossipMessage({
    message: a.message, expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1,
  });
  const verifiedB = await verifyMiningGossipMessage({
    message: b.message, expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1,
  });
  const cache = new MiningGossipReplayCache({ maxEntries: 1 });
  assert.equal(cache.accept(verifiedA, { now: NOW + 1 }), true);
  assert.throws(() => cache.accept(verifiedB, { now: NOW + 1 }), { code: "MINING_GOSSIP_CACHE_FULL" });
});

test("replay cache refuses caller-forged unverified message objects", () => {
  const cache = new MiningGossipReplayCache({ maxEntries: 2 });
  assert.throws(() => cache.accept({
    messageId: "aa".repeat(32),
    expiresAt: NOW + 10_000,
  }, { now: NOW }), { code: "MINING_GOSSIP_CACHE_INPUT_INVALID" });
});

test("a sender cannot equivocate with two signed messages at the same sequence", async () => {
  const identity = await createNodeIdentity();
  const first = await createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_ANNOUNCE",
    sequence: 11, body: { jobId: "11".repeat(32) }, now: NOW,
  });
  const conflicting = await createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_ANNOUNCE",
    sequence: 11, body: { jobId: "22".repeat(32) }, now: NOW,
  });
  const verifiedFirst = await verifyMiningGossipMessage({
    message: first, expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1,
  });
  const verifiedConflict = await verifyMiningGossipMessage({
    message: conflicting, expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1,
  });
  const cache = new MiningGossipReplayCache();
  assert.equal(cache.accept(verifiedFirst, { now: NOW + 1 }), true);
  assert.throws(
    () => cache.accept(verifiedConflict, { now: NOW + 1 }),
    { code: "MINING_GOSSIP_EQUIVOCATION" },
  );
});

test("replay cache permits bounded out-of-order delivery but rejects stale sequences", async () => {
  const identity = await createNodeIdentity();
  const make = async (sequence) => createMiningGossipMessage({
    identity, chainId: CHAIN, genesisHash: GENESIS, type: "WORK_STATUS",
    sequence, body: { sequence }, now: NOW,
  });
  const messages = await Promise.all([make(200), make(100), make(71)]);
  const verified = await Promise.all(messages.map((message) => verifyMiningGossipMessage({
    message, expectedChainId: CHAIN, expectedGenesisHash: GENESIS, now: NOW + 1,
  })));
  const cache = new MiningGossipReplayCache();
  assert.equal(cache.accept(verified[0], { now: NOW + 1 }), true);
  assert.equal(cache.accept(verified[1], { now: NOW + 1 }), true);
  assert.throws(
    () => cache.accept(verified[2], { now: NOW + 1 }),
    { code: "MINING_GOSSIP_SEQUENCE_STALE" },
  );
});
