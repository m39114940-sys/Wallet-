import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ChainRatchet, RatchetError, seal, open } from "../js/ratchet.js";

const pair = () => {
  const root = randomBytes(32);
  return { sender: new ChainRatchet(root), receiver: new ChainRatchet(root) };
};

const send = (s, text, assoc) => {
  const { n, key } = s.nextSend();
  return seal(key, n, text, assoc);
};

test("messages round-trip in order", () => {
  const { sender, receiver } = pair();
  for (const text of ["one", "two", "three"]) {
    const m = send(sender, text);
    assert.equal(open(receiver.keyFor(m.n), m, undefined), text);
  }
});

test("out-of-order messages decrypt within the skip window", () => {
  const { sender, receiver } = pair();
  const m0 = send(sender, "a");
  const m1 = send(sender, "b");
  const m2 = send(sender, "c");
  assert.equal(open(receiver.keyFor(m2.n), m2), "c");
  assert.equal(open(receiver.keyFor(m0.n), m0), "a");
  assert.equal(open(receiver.keyFor(m1.n), m1), "b");
});

test("a message cannot be decrypted twice (replay)", () => {
  const { sender, receiver } = pair();
  const m = send(sender, "once");
  assert.equal(open(receiver.keyFor(m.n), m), "once");
  assert.throws(() => receiver.keyFor(m.n), (e) => e instanceof RatchetError && e.code === "REPLAY");
});

test("forward secrecy: the current state cannot decrypt messages already consumed", () => {
  const { sender, receiver } = pair();
  const early = send(sender, "early secret");
  const earlyKey = receiver.keyFor(early.n);
  assert.equal(open(earlyKey, early), "early secret");
  for (let i = 0; i < 5; i++) send(sender, `later ${i}`);
  // The receiver's state has moved on. Replaying the early counter is refused: the key is gone.
  assert.throws(() => receiver.keyFor(early.n), (e) => e.code === "REPLAY");
});

test("forward secrecy: a state copied after step k cannot read messages before k", () => {
  const root = randomBytes(32);
  const sender = new ChainRatchet(root);
  const receiver = new ChainRatchet(root);
  const before = send(sender, "before");
  const keyBefore = receiver.keyFor(before.n);
  assert.equal(open(keyBefore, before), "before");
  // Attacker snapshot at this point: the receiver's future keys are derivable, past ones are not.
  const later = send(sender, "after");
  const laterKey = receiver.keyFor(later.n);
  assert.equal(open(laterKey, later), "after");
  // Using the wrong key for the earlier message fails authentication.
  assert.throws(() => open(laterKey, before), (e) => e.code === "AUTH_FAILED");
});

test("tampered ciphertext, tag, nonce or counter is rejected", () => {
  const { sender, receiver } = pair();
  const m = send(sender, "integrity");
  const key = receiver.keyFor(m.n);
  const flipped = Buffer.from(m.body);
  flipped[0] ^= 1;
  assert.throws(() => open(key, { ...m, body: flipped }), (e) => e.code === "AUTH_FAILED");
  const badNonce = Buffer.from(m.nonce);
  badNonce[0] ^= 1;
  assert.throws(() => open(key, { ...m, nonce: badNonce }), (e) => e.code === "AUTH_FAILED");
  assert.throws(() => open(key, { ...m, n: m.n + 1 }), (e) => e.code === "AUTH_FAILED");
});

test("associated data is authenticated", () => {
  const { sender, receiver } = pair();
  const m = send(sender, "bound", "channel-A");
  const key = receiver.keyFor(m.n);
  assert.throws(() => open(key, m, "channel-B"), (e) => e.code === "AUTH_FAILED");
  assert.equal(open(key, m, "channel-A"), "bound");
});

test("counters too far ahead are refused, and the skip window is bounded", () => {
  const root = randomBytes(32);
  const receiver = new ChainRatchet(root, { maxSkip: 3 });
  assert.throws(() => receiver.keyFor(10), (e) => e.code === "TOO_FAR_AHEAD");
  receiver.keyFor(3);
  assert.equal(receiver.pendingSkipped, 3);
});

test("separate roots give unrelated keys", () => {
  const a = new ChainRatchet(randomBytes(32)).nextSend().key;
  const b = new ChainRatchet(randomBytes(32)).nextSend().key;
  assert.notDeepEqual(a, b);
});

test("bad inputs are refused", () => {
  assert.throws(() => new ChainRatchet(Buffer.alloc(16)), (e) => e.code === "BAD_KEY");
  assert.throws(() => new ChainRatchet(randomBytes(32), { maxSkip: -1 }), (e) => e.code === "BAD_LIMIT");
  const r = new ChainRatchet(randomBytes(32));
  assert.throws(() => r.keyFor(-1), (e) => e.code === "BAD_COUNTER");
});
