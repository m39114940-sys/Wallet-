import { randomBytes } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { admissionWorkDigest } from "./p2p-admission-hashcash.js";

const NONCE_BYTES = 16;
const DEFAULT_MAX_ATTEMPTS = 1_000_000;
const DEFAULT_DEADLINE_MS = 30_000;
const YIELD_EVERY = 2048;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function incrementNonce(nonce) {
  for (let i = nonce.length - 1; i >= 0; i--) {
    nonce[i] = (nonce[i] + 1) & 0xff;
    if (nonce[i] !== 0) return true;
  }
  return false;
}

/**
 * Solve a verifier-issued admission challenge on the client.
 * Work is bounded, cancellable, and periodically yields so callers can keep
 * timers and UI/network processing responsive. The verifier remains authoritative.
 */
export async function solveAdmissionChallenge(challenge, {
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  signal,
  now = () => Date.now(),
} = {}) {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 ||
      typeof now !== "function") fail("ADMISSION_SOLVER_CONFIG_INVALID");
  if (signal !== undefined && (!signal || typeof signal.aborted !== "boolean")) {
    fail("ADMISSION_SOLVER_SIGNAL_INVALID");
  }

  // Reject malformed server challenges before doing any work. The verifier remains
  // authoritative, but a broken challenge must never turn into a zero-work "solution".
  if (!challenge || typeof challenge !== "object" || Array.isArray(challenge) ||
      !Number.isSafeInteger(challenge.difficultyBits) ||
      challenge.difficultyBits < 1 || challenge.difficultyBits > 28) {
    fail("ADMISSION_SOLVER_CHALLENGE_INVALID");
  }

  const startedAt = now();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) fail("ADMISSION_SOLVER_CLOCK_INVALID");
  const deadline = startedAt + deadlineMs;
  if (!Number.isSafeInteger(deadline)) fail("ADMISSION_SOLVER_CONFIG_INVALID");

  const nonce = randomBytes(NONCE_BYTES);
  for (let attempts = 0; attempts < maxAttempts; attempts++) {
    if (signal?.aborted) fail("ADMISSION_SOLVER_ABORTED");
    const currentTime = now();
    if (!Number.isSafeInteger(currentTime) || currentTime < startedAt) {
      fail("ADMISSION_SOLVER_CLOCK_INVALID");
    }
    if (currentTime >= deadline) fail("ADMISSION_SOLVER_DEADLINE");
    const solutionNonce = nonce.toString("hex");
    const digest = admissionWorkDigest(challenge, solutionNonce);
    const bits = challenge.difficultyBits;
    const wholeBytes = Math.floor(bits / 8);
    const remainingBits = bits % 8;
    let valid = true;
    for (let i = 0; i < wholeBytes; i++) {
      if (digest.slice(i * 2, i * 2 + 2) !== "00") { valid = false; break; }
    }
    if (valid && remainingBits !== 0) {
      const byte = Number.parseInt(digest.slice(wholeBytes * 2, wholeBytes * 2 + 2), 16);
      valid = (byte >>> (8 - remainingBits)) === 0;
    }
    if (valid) return Object.freeze({ solutionNonce, digest, attempts: attempts + 1 });
    if (!incrementNonce(nonce)) fail("ADMISSION_SOLVER_NONCE_EXHAUSTED");
    if ((attempts + 1) % YIELD_EVERY === 0) await yieldToEventLoop();
  }
  fail("ADMISSION_SOLVER_ATTEMPTS_EXHAUSTED");
}
