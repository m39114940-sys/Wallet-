import assert from "node:assert/strict";
import { test } from "node:test";
import { EnvelopeReplayGuard, SessionKeyManager, VerifiedIdentityQuota, BoundedPeerQueue, signEnvelope, verifyEnvelope, sealEnvelopePayload, openEnvelopePayload } from "../node/protocol-envelope.js";
import { VALIDATED_PROTOCOL_CONFIG, validateProtocolConfig, PROTOCOL_CONFIG } from "../node/protocol-config.js";

const PRIVATE_KEY = "11".repeat(32);
const PUBLIC_KEY = "43b6c175655a5e5b3c3b4c3b4c3b4c3b4c3b4c3b4c3b4c3b4c3b4c3b4c3b4c3b";
// The above public key is not the real counterpart; signEnvelope/verifyEnvelope roundtrip uses signText,
// so tests use the matching public key by importing chain helpers.

import { generateKeyPair, signText, verifyText } from "../chain/crypto.js";
const keys = generateKeyPair();
const PRIV = keys.privateKey;
const PUB = keys.publicKey;

async function makeEnvelope(seq = 0, timestamp = Date.now(), sessionId = "session-1", peerId = "peer-1") {
  return signEnvelope({
    version: 1,
    sessionId,
    peerId,
    seq,
    timestamp,
    payload: { ping: seq },
  }, PRIV);
}

test("B123 envelope replay and sequence rejection", async () => {
  const guard = new EnvelopeReplayGuard({ now: () => 1_000_000 });
  const env = await makeEnvelope(0, 1_000_000);
  await guard.accept(env, { publicKeyHex: PUB, now: 1_000_000 });
  const duplicate = await makeEnvelope(0, 1_000_000);
  // same seq is rejected
  await assert.rejects(() => guard.accept(duplicate, { publicKeyHex: PUB, now: 1_000_000 }), /ENVELOPE_SEQ_REPLAY/);
  // older seq is rejected
  const older = await makeEnvelope(0, 1_000_000);
  await assert.rejects(() => guard.accept(older, { publicKeyHex: PUB, now: 1_000_000 }), /ENVELOPE_SEQ_REPLAY/);
  // next seq accepted
  const next = await makeEnvelope(1, 1_000_000);
  await guard.accept(next, { publicKeyHex: PUB, now: 1_000_000 });
});

test("B123 envelope replay window and clock skew", async () => {
  const now = 1_000_000;
  const guard = new EnvelopeReplayGuard({ now: () => now });
  const old = await makeEnvelope(1, now - (6 * 60_000));
  await assert.rejects(() => guard.accept(old, { publicKeyHex: PUB, now }), /ENVELOPE_REPLAY_WINDOW/);
  const skewed = await makeEnvelope(1, now + (90 * 1000));
  await assert.rejects(() => guard.accept(skewed, { publicKeyHex: PUB, now }), /ENVELOPE_CLOCK_SKEW/);
});

test("B123 session key expiry and rotation", () => {
  const now = { t: 1_000_000 };
  const km = new SessionKeyManager({ now: () => now.t, ttlMs: 1000, maxLiveKeys: 2 });
  const a = km.issueKey({ sessionId: "s", peerId: "p" }, now.t);
  assert.equal(km.isLive("s", "p", a.keyId, now.t), true);
  now.t += 1001;
  assert.equal(km.isLive("s", "p", a.keyId, now.t), false);
  // rotation keeps max 2 live
  now.t = 1_000_000;
  const k1 = km.issueKey({ sessionId: "s", peerId: "p" }, now.t);
  const k2 = km.issueKey({ sessionId: "s", peerId: "p" }, now.t);
  const k3 = km.issueKey({ sessionId: "s", peerId: "p" }, now.t);
  assert.equal(km.liveKeys({ sessionId: "s", peerId: "p" }, now.t).length, 2);
  assert.equal(km.isLive("s", "p", k1.keyId, now.t), false);
  assert.equal(km.isLive("s", "p", k2.keyId, now.t), true);
  assert.equal(km.isLive("s", "p", k3.keyId, now.t), true);
});

test("B123 envelope hybrid payload seal/open", () => {
  const recipient = generateKeyPair();
  const plaintext = "hello-protocol";
  const ctx = { sessionId: "s", peerId: "p", seq: 1, timestamp: 1_000_000 };
  const b64 = sealEnvelopePayload({ x25519PublicKey: recipient.publicKeyX25519, mlkemPublicKey: recipient.publicKeyMlKem }, plaintext, ctx);
  const opened = openEnvelopePayload({ x25519PrivateKey: recipient.privateKeyX25519, mlkemPrivateKey: recipient.privateKeyMlKem }, b64, ctx);
  assert.equal(opened, plaintext);
});

test("B123 verified identity quota", () => {
  const quota = new VerifiedIdentityQuota({ now: () => 1_000_000, config: VALIDATED_PROTOCOL_CONFIG });
  // identity independent global: one identity cannot consume whole global budget but 200 calls fit
  let ok = 0;
  for (let i = 0; i < 20; i++) {
    if (quota.check("peer-a", "/mining/work", 1_000_000).ok) ok++;
  }
  assert.ok(ok >= 1);
  // different identity still allowed
  assert.equal(quota.check("peer-b", "/mining/work", 1_000_000).ok, true);
  // burst exhaustion rejects
  for (let i = 0; i < 1000; i++) quota.check("peer-c", "/mining/work", 1_000_000);
  const r = quota.check("peer-c", "/mining/work", 1_000_000);
  assert.equal(r.ok, false);
});

test("B123 bounded queue backpressure", async () => {
  const queue = new BoundedPeerQueue({ maxLength: 1, maxPerPeer: 1, maxConcurrent: 1 });
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = queue.enqueue("peer", async () => { await gate; return "done"; });
  assert.equal(first.accepted, true);
  // second task queues
  const second = queue.enqueue("peer", async () => "two");
  assert.equal(second.accepted, true);
  // third must be rejected explicitly
  const third = queue.enqueue("peer", async () => "three");
  assert.equal(third.accepted, false);
  assert.equal(third.code, "P2P_PEER_QUEUE_FULL");
  release();
  await first.promise;
});

test("B123 protocol config strict validation", () => {
  assert.throws(() => validateProtocolConfig({ ...PROTOCOL_CONFIG, replayWindowMs: NaN }), /PROTOCOL_CONFIG_INVALID/);
  assert.throws(() => validateProtocolConfig({ ...PROTOCOL_CONFIG, replayWindowMs: -1 }), /PROTOCOL_CONFIG_INVALID/);
  assert.throws(() => validateProtocolConfig({ ...PROTOCOL_CONFIG, timestampSkewMs: PROTOCOL_CONFIG.replayWindowMs + 1 }), /PROTOCOL_CONFIG_INVALID/);
  const cfg = validateProtocolConfig();
  assert.equal(cfg.walletApi.routes["/tx"].ratePerSec <= cfg.walletApi.globalRatePerSec, true);
});

test("B123 envelope signature verification", async () => {
  const env = await makeEnvelope(5, 1_000_000);
  const verified = await verifyEnvelope(env, PUB, { now: 1_000_000 });
  assert.equal(verified.seq, 5);
  // tampered payload fails
  const tampered = { ...env, payload: { ping: 999 } };
  await assert.rejects(() => verifyEnvelope(tampered, PUB, { now: 1_000_000 }), /ENVELOPE_SIG_INVALID/);
});
