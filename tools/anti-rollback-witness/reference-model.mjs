// Test-only in-memory model of one witness's atomic reservation contract.
// This is NOT a network service, durable store, quorum implementation, or signer.
const HASH = /^[0-9a-f]{64}$/;
const OPERATIONS = new Set(["proposal", "prevote", "precommit"]);

const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  throw error;
};

function validateRequest(request) {
  const expected = [
    "chainId", "validatorId", "keyEpoch", "height", "round",
    "operation", "payloadDigest", "requestId", "policyGeneration",
  ].sort();
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).sort().join("|") !== expected.join("|") ||
      typeof request.chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(request.chainId) ||
      typeof request.validatorId !== "string" || !HASH.test(request.validatorId) ||
      !Number.isSafeInteger(request.keyEpoch) || request.keyEpoch < 0 ||
      !Number.isSafeInteger(request.height) || request.height < 1 ||
      !Number.isSafeInteger(request.round) || request.round < 0 ||
      !OPERATIONS.has(request.operation) ||
      !HASH.test(request.payloadDigest) || !HASH.test(request.requestId) ||
      !Number.isSafeInteger(request.policyGeneration) || request.policyGeneration < 1) {
    fail("WITNESS_REQUEST_INVALID");
  }
}

export function witnessSlotKey(request) {
  validateRequest(request);
  // Internal map key only; this model does not define production wire encoding.
  return JSON.stringify([
    request.chainId, request.validatorId, request.keyEpoch,
    request.height, request.round, request.operation,
  ]);
}

function sameReservation(record, request) {
  return record.requestId === request.requestId &&
    record.payloadDigest === request.payloadDigest &&
    record.policyGeneration === request.policyGeneration;
}

export class InMemoryWitnessReferenceModel {
  constructor({ policyGeneration = 1 } = {}) {
    if (!Number.isSafeInteger(policyGeneration) || policyGeneration < 1) {
      throw new TypeError("WITNESS_POLICY_GENERATION_INVALID");
    }
    this.policyGeneration = policyGeneration;
    this.sequence = 0;
    this.available = true;
    this.records = new Map();
    this.conflicts = [];
  }

  setAvailable(available) {
    if (typeof available !== "boolean") throw new TypeError("availability must be boolean");
    this.available = available;
  }

  reserve(request) {
    validateRequest(request);
    if (!this.available) fail("WITNESS_UNAVAILABLE");
    if (request.policyGeneration !== this.policyGeneration) fail("WITNESS_POLICY_GENERATION_STALE");

    const key = witnessSlotKey(request);
    const prior = this.records.get(key);
    if (prior) {
      if (sameReservation(prior, request)) {
        return Object.freeze({ outcome: "duplicate", receipt: structuredClone(prior) });
      }
      const evidence = Object.freeze({
        slot: key,
        accepted: structuredClone(prior),
        rejected: structuredClone(request),
        observedAtSequence: this.sequence,
      });
      this.conflicts.push(evidence);
      fail("WITNESS_SLOT_CONFLICT");
    }

    // This synchronous compare-and-set is the model's atomic linearization point.
    const receipt = Object.freeze({
      ...structuredClone(request),
      witnessSequence: ++this.sequence,
      outcome: "reserved",
    });
    this.records.set(key, receipt);
    return Object.freeze({ outcome: "reserved", receipt: structuredClone(receipt) });
  }

  reconcile(request) {
    validateRequest(request);
    if (!this.available) fail("WITNESS_UNAVAILABLE");
    if (request.policyGeneration !== this.policyGeneration) fail("WITNESS_POLICY_GENERATION_STALE");
    const receipt = this.records.get(witnessSlotKey(request));
    if (!receipt) fail("WITNESS_RESERVATION_NOT_FOUND");
    if (!sameReservation(receipt, request)) fail("WITNESS_RECONCILIATION_CONFLICT");
    return structuredClone(receipt);
  }

  snapshotForTest() {
    return structuredClone({
      policyGeneration: this.policyGeneration,
      sequence: this.sequence,
      records: [...this.records.entries()],
      conflicts: this.conflicts,
    });
  }
}
