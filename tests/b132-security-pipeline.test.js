import test from "node:test";
import assert from "node:assert/strict";

import { SecurityPipeline, SecurityPipelineError } from "../node/security-pipeline.js";
import { P2PRateLimiter } from "../node/p2p-rate-limits.js";
import { createPeerReputationLedger } from "../node/peer-reputation.js";
import { generateKeyPairSync } from "node:crypto";
import { signEnvelope, verifyEnvelope } from "../node/protocol-envelope.js";
import { generateHybridKeyPair, signHybrid } from "../chain/pqc/hybrid-signature.js";

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateHex: privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
    publicHex: publicKey.export({ type: "spki", format: "der" }).toString("hex").slice(-64),
  };
}

test("B132: ordered pipeline passes size -> rate -> reputation -> handler", async () => {
  const rl = new P2PRateLimiter({ ratePerSec: 10, burst: 10 });
  const pipeline = new SecurityPipeline({
    name: "test",
    now: () => 1000,
    limits: { maxMessageBytes: 100 },
    rateChecks: [],
  });
  const calls = [];
  const result = await pipeline.run({
    peerId: "peer-a",
    size: 10,
    sizeLimit: 100,
    rateChecks: [{ allow: () => rl.allow("peer-a"), code: "RATE_LIMITED" }],
  }, async () => {
    calls.push("handler");
    return "ok";
  });
  assert.equal(result, "ok");
  assert.deepEqual(calls, ["handler"]);
  const report = pipeline.report();
  assert.equal(report.counters.accepted, 1);
  assert.equal(report.counters.rejected, 0);
  assert.deepEqual(report.order, ["size", "rate", "envelope", "signature", "reputation", "handler"]);
});

test("B132: oversized request is rejected at size stage", async () => {
  const pipeline = new SecurityPipeline({ now: () => 1000, limits: { maxMessageBytes: 10 } });
  await assert.rejects(
    () => pipeline.run({ peerId: "peer-b", size: 100, sizeLimit: 10 }, async () => "no"),
    (e) => e instanceof SecurityPipelineError && e.stage === "size" && e.code === "P2P_MESSAGE_TOO_LARGE",
  );
  assert.equal(pipeline.report().counters.byStage.size, 1);
});

test("B132: PQ-required path rejects classic-only signature", async () => {
  const pipeline = new SecurityPipeline({ now: () => 1000, requirePostQuantum: false });
  await assert.rejects(
    () => pipeline.run({
      peerId: "peer-c",
      requirePostQuantum: true,
      missingPqCode: "POST_QUANTUM_SIGNATURE_REQUIRED",
      postQuantum: null,
    }, async () => "no"),
    (e) => e instanceof SecurityPipelineError && e.stage === "signature" && e.code === "POST_QUANTUM_SIGNATURE_REQUIRED",
  );
});

test("B132: hybrid signature passes PQ-required path", async () => {
  const kp = generateHybridKeyPair({ seed: new Uint8Array(32).fill(7), enabled: true });
  const message = "hello-pq";
  const sig = signHybrid(kp, message, { enabled: true });
  const envBytes = sig instanceof Uint8Array ? sig : sig.signature ?? sig;
  const pipeline = new SecurityPipeline({ now: () => 1000 });
  await pipeline.run({
    peerId: "peer-d",
    requirePostQuantum: true,
    postQuantum: {
      signature: Buffer.from(envBytes).toString("hex"),
      ed25519PublicKey: Buffer.from(kp.ed25519.publicKey).toString("hex"),
      mldsa65PublicKey: Buffer.from(kp.mldsa65.publicKey).toString("hex"),
      message,
    },
  }, async () => "ok");
  assert.equal(pipeline.report().counters.accepted, 1);
});

test("B132: banned peer is rejected at reputation stage", async () => {
  const ledger = createPeerReputationLedger({ now: () => 1000 });
  ledger.recordOffenses("peer-e", { DOUBLE_SIGNED_VOTE: 2 }, 1000);
  const pipeline = new SecurityPipeline({ now: () => 1000, reputation: ledger });
  await assert.rejects(
    () => pipeline.run({ peerId: "peer-e" }, async () => "no"),
    (e) => e instanceof SecurityPipelineError && e.stage === "reputation" && e.code === "PEER_BANNED",
  );
});

test("B132: envelope stage verifies signed envelope", async () => {
  const keys = keypair();
  const env = await signEnvelope({ version: 1, sessionId: "s", peerId: "peer-g", seq: 1, timestamp: 1000, payload: { x: 1 } }, keys.privateHex);
  const { EnvelopeReplayGuard } = await import("../node/protocol-envelope.js");
  const guard = new EnvelopeReplayGuard({ now: () => 1000 });
  const pipeline = new SecurityPipeline({ now: () => 1000, envelopeGuard: guard });
  const result = await pipeline.run({
    peerId: "peer-g",
    envelope: env,
    publicKeyHex: keys.publicHex,
  }, async () => "ok");
  assert.equal(result, "ok");
});

test("B132: duplicate rate limiter does not double count when injected", async () => {
  const ledger = null;
  const calls = { n: 0 };
  const rateCheck = () => { calls.n += 1; return calls.n <= 1; };
  const pipeline = new SecurityPipeline({
    now: () => 1000,
    ddosGuard: (function () {
      // minimal ddos-like object
      return { allow: (peer, size) => { void peer; void size; return rateCheck(); }, lastReason: null };
    })(),
  });
  await pipeline.run({ peerId: "peer-f", ddosSize: 0 }, async () => "first");
  await assert.rejects(
    () => pipeline.run({ peerId: "peer-f", ddosSize: 0 }, async () => "second"),
    (e) => e.code === "RATE_LIMITED",
  );
  // rateCheck invoked exactly once per request
  assert.equal(calls.n, 2);
});
