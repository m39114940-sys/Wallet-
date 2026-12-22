import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createAdmissionChallenge, verifyAdmissionProof } from "../node/p2p-admission-hashcash.js";
import { solveAdmissionChallenge } from "../node/p2p-admission-solver.js";

const secret = Buffer.alloc(32, 0x5a);
const payloadDigest = createHash("sha256").update("exact-request-bytes").digest("hex");
const challenge = createAdmissionChallenge({
  secret,
  chainId: "snn-testnet",
  purpose: "peer-hello",
  payloadDigest,
  difficultyBits: 4,
  nowMs: 1000,
});

test("client solver returns a proof accepted by the verifier", async () => {
  const result = await solveAdmissionChallenge(challenge);
  assert.match(result.solutionNonce, /^[0-9a-f]{32}$/);
  assert.equal(result.digest.length, 64);
  assert.ok(result.attempts >= 1);
  assert.equal(verifyAdmissionProof({
    secret,
    challenge,
    solutionNonce: result.solutionNonce,
    expectedChainId: "snn-testnet",
    expectedPurpose: "peer-hello",
    expectedPayloadDigest: payloadDigest,
    nowMs: 1100,
  }).valid, true);
});

test("solver rejects pre-aborted work without returning a proof", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    solveAdmissionChallenge(challenge, { signal: controller.signal }),
    (error) => error.code === "ADMISSION_SOLVER_ABORTED",
  );
});

test("solver enforces attempt and deadline bounds", async () => {
  await assert.rejects(
    solveAdmissionChallenge(challenge, { maxAttempts: 0 }),
    (error) => error.code === "ADMISSION_SOLVER_CONFIG_INVALID",
  );
  const times = [1000, 1001];
  await assert.rejects(
    solveAdmissionChallenge(challenge, { deadlineMs: 1, now: () => times.shift() ?? 1001 }),
    (error) => error.code === "ADMISSION_SOLVER_DEADLINE",
  );
});

test("solver rejects malformed cancellation signals", async () => {
  await assert.rejects(
    solveAdmissionChallenge(challenge, { signal: {} }),
    (error) => error.code === "ADMISSION_SOLVER_SIGNAL_INVALID",
  );
});
