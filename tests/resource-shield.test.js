import test from "node:test";
import assert from "node:assert/strict";
import { PeerAdmissionShield } from "../node/resource-shield.js";

test("authenticated identity quota cannot be bypassed by rotating source addresses", () => {
  const shield = new PeerAdmissionShield({
    sourceRatePerSec: 10, sourceBurst: 10,
    identityRatePerSec: 2, identityBurst: 2,
    maxConcurrent: 10,
  });
  const first = shield.acquire({ source: "ip-a", identity: "cert-pinned-peer" });
  const second = shield.acquire({ source: "ip-b", identity: "cert-pinned-peer" });
  const third = shield.acquire({ source: "ip-c", identity: "cert-pinned-peer" });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(third.allowed, false);
  assert.equal(third.reason, "identity-rate");
  first.release();
  second.release();
});

test("source quota remains effective when identities differ", () => {
  const shield = new PeerAdmissionShield({
    sourceRatePerSec: 1, sourceBurst: 1,
    identityRatePerSec: 10, identityBurst: 10,
  });
  const first = shield.acquire({ source: "shared-nat", identity: "peer-a" });
  const second = shield.acquire({ source: "shared-nat", identity: "peer-b" });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, false);
  assert.equal(second.reason, "source-rate");
  first.release();
});

test("global in-flight cap is released exactly once", () => {
  const shield = new PeerAdmissionShield({ maxConcurrent: 1 });
  const first = shield.acquire({ source: "ip-a" });
  assert.equal(first.allowed, true);
  assert.equal(shield.acquire({ source: "ip-b" }).reason, "global-concurrency");
  first.release();
  first.release();
  assert.equal(shield.active, 0);
  assert.equal(shield.acquire({ source: "ip-b" }).allowed, true);
});

test("bucket tables are bounded and reclaim only idle oldest entries", () => {
  let now = 1_000;
  const shield = new PeerAdmissionShield({ maxBuckets: 2, bucketIdleMs: 100, now: () => now });
  assert.equal(shield.acquire({ source: "a" }).allowed, true);
  assert.equal(shield.acquire({ source: "b" }).allowed, true);
  assert.equal(shield.acquire({ source: "c" }).reason, "source-table-full");
  now += 101;
  assert.equal(shield.acquire({ source: "c" }).allowed, true);
  assert.equal(shield.sourceBuckets.regular.size, 2);
});

test("clock rollback cannot refill buckets or move time backwards", () => {
  let now = 1_000;
  const shield = new PeerAdmissionShield({
    sourceRatePerSec: 1, sourceBurst: 1, now: () => now,
  });
  assert.equal(shield.acquire({ source: "a" }).allowed, true);
  now = 500;
  assert.equal(shield.acquire({ source: "a" }).reason, "source-rate");
});

test("identity table saturation cannot reset an existing source quota", () => {
  const shield = new PeerAdmissionShield({
    sourceRatePerSec: 1, sourceBurst: 1,
    identityRatePerSec: 10, identityBurst: 10,
    maxBuckets: 1,
  });
  assert.equal(shield.acquire({ source: "ip-a", identity: "peer-a" }).allowed, true);
  assert.equal(shield.acquire({ source: "ip-a", identity: "peer-b" }).reason, "identity-table-full");
  assert.equal(shield.acquire({ source: "ip-a", identity: "peer-a" }).reason, "source-rate");
});

test("regular traffic cannot consume reserved consensus handler capacity", () => {
  const shield = new PeerAdmissionShield({
    maxConcurrent: 4,
    reservedCritical: 1,
    sourceRatePerSec: 20,
    sourceBurst: 20,
  });
  const regular = [
    shield.acquire({ source: "r1" }),
    shield.acquire({ source: "r2" }),
    shield.acquire({ source: "r3" }),
  ];
  assert.ok(regular.every((entry) => entry.allowed));
  assert.equal(shield.acquire({ source: "r4" }).reason, "global-concurrency");
  const consensus = shield.acquire({ source: "validator", lane: "critical" });
  assert.equal(consensus.allowed, true);
  assert.equal(shield.active, 4);
  regular.forEach((entry) => entry.release());
  consensus.release();
});

test("critical traffic still respects the absolute concurrency ceiling", () => {
  const shield = new PeerAdmissionShield({ maxConcurrent: 2, reservedCritical: 1 });
  const first = shield.acquire({ source: "v1", lane: "critical" });
  const second = shield.acquire({ source: "v2", lane: "critical" });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(shield.acquire({ source: "v3", lane: "critical" }).reason, "global-concurrency");
});

test("regular request quota exhaustion does not starve consensus lane", () => {
  const shield = new PeerAdmissionShield({
    sourceRatePerSec: 1, sourceBurst: 1,
    identityRatePerSec: 1, identityBurst: 1,
    maxConcurrent: 4, reservedCritical: 1,
  });
  const regular = shield.acquire({ source: "same-ip", identity: "same-cert" });
  assert.equal(regular.allowed, true);
  regular.release();
  assert.equal(shield.acquire({ source: "same-ip", identity: "same-cert" }).reason, "source-rate");
  const critical = shield.acquire({ source: "same-ip", identity: "same-cert", lane: "critical" });
  assert.equal(critical.allowed, true);
  critical.release();
});
