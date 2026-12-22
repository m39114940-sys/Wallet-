// Idempotent key-provider wrapper with a circuit breaker.
//
// Wraps a key provider exposing `invoke(request)` (and optionally
// `getOperationStatus(request)`) and enforces:
//   - a stable idempotency key per authorization (derived from the operation ID
//     and request digest), so the same signing request is never executed twice;
//   - replay of a previously completed operation returns the cached result;
//   - a repeated operation ID with a different digest is rejected;
//   - a circuit breaker opens after repeated failures and rejects fast until
//     a cooldown elapses.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function idempotencyKey(request) {
  const opId = request?.operationId ?? request?.operation?.operationId ?? request?.requestDigest;
  const digest = request?.requestDigest ?? request?.operation?.requestDigest ?? request?.messageDigest;
  const fence = request?.fenceEpoch ?? request?.operation?.fenceEpoch ?? 0;
  return createHash("sha256")
    .update(JSON.stringify(["SNN-KEY-IDEMPOTENCY-v1", opId, digest, fence]))
    .digest("hex");
}

export function createIdempotentKeyProvider({ provider, failureThreshold = 3, cooldownMs = 1000 } = {}) {
  if (!provider || typeof provider.invoke !== "function") {
    throw new TypeError("a key provider with invoke() is required");
  }
  if (!Number.isSafeInteger(failureThreshold) || failureThreshold < 1) {
    throw new TypeError("failureThreshold must be a positive safe integer");
  }
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) {
    throw new TypeError("cooldownMs must be a non-negative safe integer");
  }
  const cache = new Map();
  let consecutiveFailures = 0;
  let openedUntil = 0;

  async function invoke(request) {
    const now = Date.now();
    if (now < openedUntil) fail("KEY_PROVIDER_CIRCUIT_OPEN");
    const key = idempotencyKey(request);
    const digest = request?.requestDigest ?? request?.operation?.requestDigest ?? request?.messageDigest;
    const cached = cache.get(key);
    if (cached) {
      if (cached.digest !== digest) fail("KEY_PROVIDER_IDEMPOTENCY_CONFLICT");
      return cached.result;
    }
    for (const [k, v] of cache) {
      if (v.operationId === (request?.operationId ?? request?.operation?.operationId) &&
          v.digest !== digest) {
        fail("KEY_PROVIDER_IDEMPOTENCY_CONFLICT");
      }
    }
    try {
      const result = await provider.invoke(request);
      consecutiveFailures = 0;
      cache.set(key, {
        digest,
        operationId: request?.operationId ?? request?.operation?.operationId,
        result,
      });
      return result;
    } catch (error) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= failureThreshold) {
        openedUntil = Date.now() + cooldownMs;
      }
      throw error;
    }
  }

  function getOperationStatus(request) {
    if (typeof provider.getOperationStatus === "function") {
      return provider.getOperationStatus(request);
    }
    const key = idempotencyKey(request);
    const cached = cache.get(key);
    if (cached) return { status: "SIGNED", signature: cached.result?.signature ?? cached.result };
    return { status: "NOT_FOUND" };
  }

  function reset() {
    consecutiveFailures = 0;
    openedUntil = 0;
  }

  return Object.freeze({
    invoke,
    getOperationStatus,
    reset,
    get circuitOpen() { return Date.now() < openedUntil; },
    get consecutiveFailures() { return consecutiveFailures; },
  });
}

export function createCircuitBreaker({ failureThreshold = 3, cooldownMs = 1000 } = {}) {
  let failures = 0;
  let openedUntil = 0;
  return {
    recordFailure() {
      failures += 1;
      if (failures >= failureThreshold) openedUntil = Date.now() + cooldownMs;
    },
    recordSuccess() { failures = 0; },
    isOpen() { return Date.now() < openedUntil; },
    reset() { failures = 0; openedUntil = 0; },
  };
}

export default createIdempotentKeyProvider;
