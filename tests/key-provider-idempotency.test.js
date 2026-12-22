import { test } from "node:test";
import assert from "node:assert/strict";
import { createIdempotentKeyProvider } from "../node/key-provider-idempotency.js";

const hex = (c) => c.repeat(64);

test("idempotent replay returns cached result", async () => {
  let calls = 0;
  const provider = { invoke: async (r) => { calls += 1; return { signature: hex("a") }; } };
  const kp = createIdempotentKeyProvider({ provider, failureThreshold: 5, cooldownMs: 10 });
  const req = { operationId: hex("1"), requestDigest: hex("2"), fenceEpoch: 1, messageDigest: hex("3") };
  const r1 = await kp.invoke(req);
  const r2 = await kp.invoke(req);
  assert.equal(calls, 1);
  assert.deepEqual(r1, r2);
});

test("same operation different digest conflicts", async () => {
  const provider = { invoke: async (r) => ({ signature: hex("a") }) };
  const kp = createIdempotentKeyProvider({ provider, failureThreshold: 5, cooldownMs: 10 });
  const req1 = { operationId: hex("1"), requestDigest: hex("2"), fenceEpoch: 1, messageDigest: hex("3") };
  await kp.invoke(req1);
  const req2 = { operationId: hex("1"), requestDigest: hex("9"), fenceEpoch: 1, messageDigest: hex("3") };
  await assert.rejects(() => kp.invoke(req2), (e) => e.code === "KEY_PROVIDER_IDEMPOTENCY_CONFLICT");
});

test("circuit breaker opens after failures", async () => {
  const provider = { invoke: async () => { throw new Error("boom"); } };
  const kp = createIdempotentKeyProvider({ provider, failureThreshold: 2, cooldownMs: 1000 });
  const req = { operationId: hex("1"), requestDigest: hex("2"), fenceEpoch: 1, messageDigest: hex("3") };
  await assert.rejects(() => kp.invoke(req));
  await assert.rejects(() => kp.invoke({ ...req, operationId: hex("4") }));
  assert.equal(kp.circuitOpen, true);
  await assert.rejects(() => kp.invoke({ ...req, operationId: hex("5") }), (e) => e.code === "KEY_PROVIDER_CIRCUIT_OPEN");
});
