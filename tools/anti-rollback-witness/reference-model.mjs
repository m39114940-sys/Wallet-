// Test-only in-memory model of one witness's atomic reservation contract.
// This is NOT a network service, durable store, quorum implementation, or signer.
const HASH = /^[0-9a-f]{64}$/;
const OPERATIONS = new Set(["proposal", "prevote", "precommit"]);
const REQUEST_KEYS = [
  "chainId", "validatorId", "keyEpoch", "height", "round",
  "operation", "payloadDigest", "requestId", "policyGeneration",
].sort();
const SNAPSHOT_KEYS = ["policyGeneration", "sequence", "records", "conflicts"];
const RECEIPT_KEYS = [...REQUEST_KEYS, "witnessSequence", "outcome"].sort();
const CONFLICT_KEYS = ["slot", "accepted", "rejected", "observedAtSequence"];

const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  throw error;
};

function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  const expected = [...keys];
  return actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key));
}

function validateRequest(request) {
  if (!exactKeys(request, REQUEST_KEYS) ||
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

function slotKey(request) {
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

function requestFromReceipt(receipt) {
  return Object.fromEntries(REQUEST_KEYS.map((key) => [key, receipt[key]]));
}

function sameReceipt(left, right) {
  return RECEIPT_KEYS.every((key) => left[key] === right[key]);
}

function conflictKey(conflict) {
  return JSON.stringify([
    conflict.slot, conflict.rejected.requestId, conflict.rejected.payloadDigest,
  ]);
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

    const key = slotKey(request);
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
      // Repeated delivery of the same conflicting request is idempotent evidence.
      const evidenceKey = conflictKey(evidence);
      if (!this.conflicts.some((item) => conflictKey(item) === evidenceKey)) {
        this.conflicts.push(evidence);
      }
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
    const receipt = this.records.get(slotKey(request));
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

  static restoreForTest(snapshot) {
    if (!exactKeys(snapshot, SNAPSHOT_KEYS) ||
        !Number.isSafeInteger(snapshot.policyGeneration) || snapshot.policyGeneration < 1 ||
        !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0 ||
        !Array.isArray(snapshot.records) || !Array.isArray(snapshot.conflicts) ||
        snapshot.sequence !== snapshot.records.length) {
      fail("WITNESS_SNAPSHOT_INVALID");
    }

    const restored = new InMemoryWitnessReferenceModel({
      policyGeneration: snapshot.policyGeneration,
    });
    const seenSequences = new Set();

    for (const entry of snapshot.records) {
      if (!Array.isArray(entry) || entry.length !== 2 ||
          typeof entry[0] !== "string" || !exactKeys(entry[1], RECEIPT_KEYS)) {
        fail("WITNESS_SNAPSHOT_INVALID");
      }
      const [key, receipt] = entry;
      const request = requestFromReceipt(receipt);
      validateRequest(request);
      if (key !== slotKey(request) ||
          receipt.policyGeneration !== snapshot.policyGeneration ||
          receipt.outcome !== "reserved" ||
          !Number.isSafeInteger(receipt.witnessSequence) ||
          receipt.witnessSequence < 1 ||
          receipt.witnessSequence > snapshot.sequence ||
          seenSequences.has(receipt.witnessSequence) ||
          restored.records.has(key)) {
        fail("WITNESS_SNAPSHOT_INVALID");
      }
      seenSequences.add(receipt.witnessSequence);
      restored.records.set(key, structuredClone(receipt));
    }

    for (let sequence = 1; sequence <= snapshot.sequence; sequence += 1) {
      if (!seenSequences.has(sequence)) fail("WITNESS_SNAPSHOT_INVALID");
    }

    const seenConflicts = new Set();
    for (const conflict of snapshot.conflicts) {
      if (!exactKeys(conflict, CONFLICT_KEYS) ||
          typeof conflict.slot !== "string" ||
          !exactKeys(conflict.accepted, RECEIPT_KEYS)) {
        fail("WITNESS_SNAPSHOT_INVALID");
      }
      const acceptedRequest = requestFromReceipt(conflict.accepted);
      validateRequest(acceptedRequest);
      validateRequest(conflict.rejected);
      const acceptedRecord = restored.records.get(conflict.slot);
      const duplicateKey = conflictKey(conflict);
      if (conflict.slot !== slotKey(acceptedRequest) ||
          conflict.slot !== slotKey(conflict.rejected) ||
          acceptedRequest.policyGeneration !== snapshot.policyGeneration ||
          conflict.rejected.policyGeneration !== snapshot.policyGeneration ||
          conflict.accepted.outcome !== "reserved" ||
          !acceptedRecord || !sameReceipt(acceptedRecord, conflict.accepted) ||
          sameReservation(conflict.accepted, conflict.rejected) ||
          !Number.isSafeInteger(conflict.observedAtSequence) ||
          conflict.observedAtSequence < conflict.accepted.witnessSequence ||
          conflict.observedAtSequence > snapshot.sequence ||
          seenConflicts.has(duplicateKey)) {
        fail("WITNESS_SNAPSHOT_INVALID");
      }
      seenConflicts.add(duplicateKey);
    }

    restored.sequence = snapshot.sequence;
    restored.conflicts = structuredClone(snapshot.conflicts);
    return restored;
  }
}
