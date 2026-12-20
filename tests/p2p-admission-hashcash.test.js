import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  admissionWorkDigest,
  createAdmissionChallenge,
  verifyAdmissionProof,
} from "../node/p2p-admission-hashcash.js";

const secret = Buffer.alloc(32, 7);
const payload = createHash("sha256").update("signed-request-body").digest("hex");
const scope = { chainId: "snn-testnet", purpose: "peer-admission", payloadDigest: payload };

function solve(challenge) {
  for (let i = 0; i < 2 ** 22; i++) {
    const nonce = i.toString(16).padStart(32, "0");
    const digest = admissionWorkDigest(challenge, nonce);
    const bits = challenge.difficultyBits;
    const whole = Math.floor(bits / 8);
    const rem = bits % 8;
    let ok = true;
    for (let j = 0; j < whole; j++) if (digest.slice(j * 2, j * 2 + 2) !== "00") ok = false;
    if (rem && (parseInt(digest.slice(whole * 2, whole * 2 + 2), 16) >>> (8 - rem)) !== 0) ok = false;
    if (ok) return nonce;
  }
  throw new Error("test solver exhausted");
}

test("issues authenticated, scoped challenge and verifies valid proof of work", () => {
  const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 8, nowMs: 1000 });
  const solutionNonce = solve(challenge);
  assert.equal(verifyAdmissionProof({
    secret, challenge, solutionNonce, ...scope, expectedChainId: scope.chainId,
    expectedPurpose: scope.purpose, expectedPayloadDigest: scope.payloadDigest, nowMs: 1100,
  }).valid, true);
});

test("rejects challenge tampering, forged MAC and altered scope", () => {
  const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 4, nowMs: 1000 });
  const solutionNonce = solve(challenge);
  assert.throws(() => verifyAdmissionProof({
    secret, challenge: { ...challenge, difficultyBits: 1 }, solutionNonce,
    expectedChainId: scope.chainId, expectedPurpose: scope.purpose,
    expectedPayloadDigest: scope.payloadDigest, nowMs: 1100,
  }), /ADMISSION_MAC_INVALID/);
  assert.throws(() => verifyAdmissionProof({
    secret, challenge, solutionNonce, expectedChainId: "snn-mainnet",
    expectedPurpose: scope.purpose, expectedPayloadDigest: payload, nowMs: 1100,
  }), /ADMISSION_SCOPE_MISMATCH/);
  assert.throws(() => verifyAdmissionProof({
    secret, challenge, solutionNonce, expectedChainId: scope.chainId,
    expectedPurpose: scope.purpose, expectedPayloadDigest: "f".repeat(64), nowMs: 1100,
  }), /ADMISSION_SCOPE_MISMATCH/);
});

test("rejects expired, future, overlong and malformed challenges", () => {
  const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 2, nowMs: 1000 });
  const solutionNonce = solve(challenge);
  const verify = (overrides = {}) => verifyAdmissionProof({
    secret, challenge, solutionNonce, expectedChainId: scope.chainId,
    expectedPurpose: scope.purpose, expectedPayloadDigest: payload, nowMs: 1100, ...overrides,
  });
  assert.throws(() => verify({ nowMs: 2000 }), /ADMISSION_CHALLENGE_INVALID/);
  assert.throws(() => verify({ nowMs: 900 }), /ADMISSION_CHALLENGE_INVALID/);
  assert.throws(() => verify({ solutionNonce: "bad" }), /ADMISSION_SOLUTION_INVALID/);
  assert.throws(() => createAdmissionChallenge({ ...scope, secret, difficultyBits: 29 }), /ADMISSION_CONFIG_INVALID/);
});

test("rejects accessor-backed challenge fields without executing getters", () => {
  const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 1, nowMs: 1000 });
  let invoked = false;
  const hostile = { ...challenge };
  Object.defineProperty(hostile, "mac", {
    enumerable: true,
    get() { invoked = true; throw new Error("getter executed"); },
  });
  assert.throws(() => verifyAdmissionProof({
    secret, challenge: hostile, solutionNonce: "0".repeat(32),
    expectedChainId: scope.chainId, expectedPurpose: scope.purpose,
    expectedPayloadDigest: payload, nowMs: 1100,
  }), /ADMISSION_CHALLENGE_INVALID/);
  assert.equal(invoked, false);
});
