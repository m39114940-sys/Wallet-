// B123: network and system protocol hardening.
// Covers final production config values and validation, signed timestamped
// envelopes (schema, signature, skew, replay window), per-session sequence
// replay rejection, session key rotation/expiry, bounded queues with explicit
// backpressure, identity-bound quotas with an independent global cap, and the
// per-session per-route wallet API budget that replaces the shared IP bucket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

import {
  PROTOCOL_CONFIG,
  VALIDATED_PROTOCOL_CONFIG,
  validateProtocolConfig,
} from "../node/protocol-config.js";
import {
  EnvelopeReplayGuard,
  SessionKeyManager,
  VerifiedIdentityQuota,
  BoundedPeerQueue,
  signEnvelope,
  verifyEnvelope,
} from "../node/protocol-envelope.js";
import { createWalletSessionLimiter } from "../node/wallet-api.js";

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateHex = privateKey.export({ type: "pkcs8", format: "der" }).toString("hex");
  const publicHex = publicKey.export({ type: "spki", format: "der" }).toString("hex").slice(-64);
  return { privateHex, publicHex };
}

const KEYS = keypair();
const hasCode = (code) => (error) => error?.code === code;
const T0 = 1_700_000_000_000;

function envelopeFields(overrides = {}) {
  return {
    version: 1,
    sessionId: "session-alpha",
    peerId: "peer-alpha",
    seq: 1,
    timestamp: T0,
    payload: { message: { jobId: "a".repeat(64) } },
    ...overrides,
  };
}

test("B123: production protocol config values are frozen and validated", () => {
  assert.equal(Object.isFrozen(VALIDATED_PROTOCOL_CONFIG), true);
  assert.equal(Object.isFrozen(VALIDATED_PROTOCOL_CONFIG.p2p), true);
  assert.equal(VALIDATED_PROTOCOL_CONFIG.replayWindowMs, 5 * 60_000);
  assert.equal(VALIDATED_PROTOCOL_CONFIG.timestampSkewMs, 60_000);
  assert.equal(VALIDATED_PROTOCOL_CONFIG.sessionKeyTtlMs, 15 * 60_000);
  assert.equal(VALIDATED_PROTOCOL_CONFIG.maxLiveSessionKeys, 2);
  assert.ok(VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer > 0);
  assert.ok(VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer <= VALIDATED_PROTOCOL_CONFIG.p2p.maxQueueLength);
  assert.equal(validateProtocolConfig().version, PROTOCOL_CONFIG.version);
});

test("B123: protocol config rejects NaN, negative and conflicting values", () => {
  assert.throws(() => validateProtocolConfig({ ...PROTOCOL_CONFIG, replayWindowMs: Number.NaN }), /positive safe integer|invalid/i);
  assert.throws(() => validateProtocolConfig({ ...PROTOCOL_CONFIG, timestampSkewMs: -1 }), /positive safe integer|invalid/i);
  assert.throws(
    () => validateProtocolConfig({
      ...PROTOCOL_CONFIG,
      p2p: { ...PROTOCOL_CONFIG.p2p, maxQueuePerPeer: PROTOCOL_CONFIG.p2p.maxQueueLength + 1 },
    }),
    /exceed|cannot/i,
  );
  assert.throws(() => validateProtocolConfig({ ...PROTOCOL_CONFIG, replayWindowMs: 0 }), /positive safe integer|invalid/i);
});

test("B123: signed envelope verifies and rejects tampering", async () => {
  const env = await signEnvelope(envelopeFields(), KEYS.privateHex);
  const verified = await verifyEnvelope(env, KEYS.publicHex, { now: T0 });
  assert.equal(verified.seq, 1);
  assert.equal(verified.payload.message.jobId, "a".repeat(64));

  const tampered = { ...env, payload: { message: { jobId: "b".repeat(64) } } };
  await assert.rejects(() => verifyEnvelope(tampered, KEYS.publicHex, { now: T0 }), hasCode("ENVELOPE_SIG_INVALID"));

  const otherKeys = keypair();
  await assert.rejects(() => verifyEnvelope(env, otherKeys.publicHex, { now: T0 }), hasCode("ENVELOPE_SIG_INVALID"));
});

test("B123: envelope rejects stale timestamps and clock skew", async () => {
  const stale = await signEnvelope(envelopeFields({ timestamp: T0 - 10 * 60_000, seq: 5 }), KEYS.privateHex);
  await assert.rejects(() => verifyEnvelope(stale, KEYS.publicHex, { now: T0 }), hasCode("ENVELOPE_REPLAY_WINDOW"));

  const skewed = await signEnvelope(envelopeFields({ timestamp: T0 + 5 * 60_000, seq: 6 }), KEYS.privateHex);
  await assert.rejects(() => verifyEnvelope(skewed, KEYS.publicHex, { now: T0 }), hasCode("ENVELOPE_CLOCK_SKEW"));
});

test("B123: replay guard rejects duplicate and older sequence numbers", async () => {
  const guard = new EnvelopeReplayGuard({ now: () => T0 });
  const first = await signEnvelope(envelopeFields({ seq: 2 }), KEYS.privateHex);
  await guard.accept(first, { publicKeyHex: KEYS.publicHex, now: T0 });

  await assert.rejects(
    () => guard.accept(first, { publicKeyHex: KEYS.publicHex, now: T0 }),
    hasCode("ENVELOPE_SEQ_REPLAY"),
  );

  const older = await signEnvelope(envelopeFields({ seq: 1 }), KEYS.privateHex);
  await assert.rejects(
    () => guard.accept(older, { publicKeyHex: KEYS.publicHex, now: T0 }),
    hasCode("ENVELOPE_SEQ_REPLAY"),
  );

  const next = await signEnvelope(envelopeFields({ seq: 3 }), KEYS.privateHex);
  await guard.accept(next, { publicKeyHex: KEYS.publicHex, now: T0 });
  assert.equal(guard.stats().rejectedSequence, 2);
});

test("B123: session keys expire after the TTL and keep at most two live keys", () => {
  const manager = new SessionKeyManager({ now: () => T0 });
  const scope = { sessionId: "s1", peerId: "p1" };
  const k1 = manager.issueKey(scope, T0);
  assert.equal(manager.isLive("s1", "p1", k1.keyId, T0), true);
  assert.equal(manager.isLive("s1", "p1", k1.keyId, T0 + 15 * 60_000 + 1), false);

  const k2 = manager.issueKey(scope, T0);
  const k3 = manager.issueKey(scope, T0);
  const live = manager.liveKeys(scope, T0);
  assert.equal(live.length, 2);
  // The oldest key is evicted once a third key is issued for the same scope.
  assert.equal(manager.isLive("s1", "p1", k1.keyId, T0), false);
  assert.deepEqual(live.map((record) => record.keyId), [k2.keyId, k3.keyId]);
});

test("B123: bounded peer queue rejects with an explicit code instead of growing", async () => {
  const queue = new BoundedPeerQueue({ maxConcurrent: 1, maxLength: 2, maxPerPeer: 2, name: "test" });
  let release;
  const running = queue.enqueue("peer-1", () => new Promise((resolve) => { release = resolve; }));
  assert.equal(running.accepted, true);
  await new Promise((resolve) => setImmediate(resolve));

  const queued = queue.enqueue("peer-1", () => "second");
  assert.equal(queued.accepted, true);
  const queuedSecond = queue.enqueue("peer-1", () => "third");
  assert.equal(queuedSecond.accepted, true);

  const rejected = queue.enqueue("peer-1", () => "fourth");
  assert.equal(rejected.accepted, false);
  assert.match(rejected.code, /P2P_(PEER_)?QUEUE_FULL/);
  assert.equal(queue.stats().queued, 2);
  assert.equal(queue.stats().backpressure, 1);

  release("first");
  await running.promise;
  await queued.promise;
  await queuedSecond.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.stats().active, 0);
  assert.equal(queue.stats().queued, 0);
});

test("B123: quotas bind to verified identity and keep an independent global cap", () => {
  const quota = new VerifiedIdentityQuota({ now: () => T0 });
  const route = "/p2p-channel";
  const perIdentity = VALIDATED_PROTOCOL_CONFIG.p2p.peerBurst;

  for (let i = 0; i < perIdentity; i += 1) {
    assert.equal(quota.check("identity-a", route, T0).ok, true);
  }
  const blocked = quota.check("identity-a", route, T0);
  assert.equal(blocked.ok, false);
  assert.match(blocked.code, /P2P_IDENTITY/);

  // A different identity is unaffected: quotas are per verified identity, not per IP.
  assert.equal(quota.check("identity-b", route, T0).ok, true);

  // Global cap still applies to everything together.
  const small = new VerifiedIdentityQuota({
    now: () => T0,
    config: {
      ...PROTOCOL_CONFIG,
      p2p: { ...PROTOCOL_CONFIG.p2p, globalBurst: 3, globalRatePerSec: 1, peerBurst: 10, peerRatePerSec: 10 },
    },
  });
  assert.equal(small.check("a", route, T0).ok, true);
  assert.equal(small.check("b", route, T0).ok, true);
  assert.equal(small.check("c", route, T0).ok, true);
  const globalBlocked = small.check("d", route, T0);
  assert.equal(globalBlocked.ok, false);
  assert.match(globalBlocked.code, /P2P_GLOBAL_RATE_LIMITED/);
});

test("B123: wallet API budget is per verified session and per route", () => {
  const routes = VALIDATED_PROTOCOL_CONFIG.walletApi.routes;
  const routeName = Object.keys(routes)[0];
  const routeCfg = routes[routeName];
  const limiter = createWalletSessionLimiter({ now: () => T0 });
  const addressA = "a".repeat(64);
  const addressB = "b".repeat(64);

  for (let i = 0; i < routeCfg.burst; i += 1) {
    assert.equal(limiter.allow(routeName, addressA), true, `request ${i} for session A`);
  }
  assert.equal(limiter.allow(routeName, addressA), false);

  // Two sessions behind the same address (for example one proxy) no longer share a bucket.
  assert.equal(limiter.allow(routeName, addressB), true);
  assert.equal(limiter.stats().rejected, 1);
});
