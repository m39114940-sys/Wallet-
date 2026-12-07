// Test-only in-memory model of durable proposal-intent semantics.
// NOT a durable journal, signer, witness, or production consensus control.
const HASH = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/;

const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  throw error;
};

const REQUEST_KEYS = [
  "chainId", "validatorId", "keyEpoch", "height", "round", "operation",
  "canonicalMessageDigest", "blockHash", "polkaRound",
  "polkaCertificateDigest", "protocolVersion", "suite", "requestId",
].sort();

function validateRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).sort().join("|") !== REQUEST_KEYS.join("|") ||
      typeof request.chainId !== "string" || !TOKEN.test(request.chainId) ||
      typeof request.validatorId !== "string" || !HASH.test(request.validatorId) ||
      !Number.isSafeInteger(request.keyEpoch) || request.keyEpoch < 0 ||
      !Number.isSafeInteger(request.height) || request.height < 1 ||
      !Number.isSafeInteger(request.round) || request.round < 0 ||
      request.operation !== "proposal" ||
      !HASH.test(request.canonicalMessageDigest) ||
      !HASH.test(request.blockHash) ||
      !Number.isSafeInteger(request.polkaRound) || request.polkaRound < -1 ||
      !(request.polkaCertificateDigest === null || HASH.test(request.polkaCertificateDigest)) ||
      (request.polkaRound === -1 && request.polkaCertificateDigest !== null) ||
      (request.polkaRound >= 0 && request.polkaCertificateDigest === null) ||
      typeof request.protocolVersion !== "string" || !TOKEN.test(request.protocolVersion) ||
      typeof request.suite !== "string" || !TOKEN.test(request.suite) ||
      !HASH.test(request.requestId)) {
    fail("PROPOSAL_INTENT_REQUEST_INVALID");
  }
}

function slotKey(request) {
  // Test-only key. Production requires a specified, versioned canonical encoding.
  return JSON.stringify([
    request.chainId, request.validatorId, request.keyEpoch,
    request.height, request.round, request.operation,
  ]);
}

function sameRequest(record, request) {
  return REQUEST_KEYS.every((key) => record.request[key] === request[key]);
}

const clone = (value) => structuredClone(value);

export class InMemoryProposalIntentModel {
  constructor() {
    this.records = new Map();
    this.conflicts = [];
  }

  reserve(request) {
    validateRequest(request);
    const key = slotKey(request);
    const prior = this.records.get(key);
    if (prior) {
      if (sameRequest(prior, request) && prior.state !== "CONFLICT") {
        return Object.freeze({ outcome: "duplicate", record: clone(prior) });
      }
      prior.state = "CONFLICT";
      this.conflicts.push(Object.freeze({
        slot: key,
        accepted: clone(prior.request),
        rejected: clone(request),
      }));
      fail("PROPOSAL_INTENT_SLOT_CONFLICT");
    }

    const record = {
      request: clone(request),
      state: "RESERVED",
      signatureDigest: null,
      publicationCount: 0,
    };
    this.records.set(key, record);
    return Object.freeze({ outcome: "reserved", record: clone(record) });
  }

  beginSigning(request) {
    const record = this.#requireExact(request);
    if (record.state !== "RESERVED") fail("PROPOSAL_INTENT_SIGNING_NOT_ALLOWED");
    record.state = "SIGNING";
    return clone(record);
  }

  markUnknownOutcome(request) {
    const record = this.#requireExact(request);
    if (record.state !== "SIGNING") fail("PROPOSAL_INTENT_UNKNOWN_STATE_INVALID");
    record.state = "UNKNOWN_OUTCOME";
    return clone(record);
  }

  recordVerifiedSignature(request, signatureDigest) {
    const record = this.#requireExact(request);
    if (record.state !== "SIGNING" && record.state !== "UNKNOWN_OUTCOME") {
      fail("PROPOSAL_INTENT_SIGNATURE_STATE_INVALID");
    }
    if (typeof signatureDigest !== "string" || !HASH.test(signatureDigest)) {
      fail("PROPOSAL_INTENT_SIGNATURE_INVALID");
    }
    record.signatureDigest = signatureDigest;
    record.state = "SIGNED";
    return clone(record);
  }

  publish(request) {
    const record = this.#requireExact(request);
    if (record.state !== "SIGNED" && record.state !== "PUBLISHED") {
      fail("PROPOSAL_INTENT_PUBLISH_NOT_ALLOWED");
    }
    record.state = "PUBLISHED";
    record.publicationCount += 1;
    return clone(record);
  }

  reconcile(request) {
    validateRequest(request);
    const record = this.records.get(slotKey(request));
    if (!record) fail("PROPOSAL_INTENT_NOT_FOUND");
    if (!sameRequest(record, request)) fail("PROPOSAL_INTENT_RECONCILIATION_CONFLICT");
    if (record.state === "CONFLICT") fail("PROPOSAL_INTENT_QUARANTINED");
    return clone(record);
  }

  snapshotForTest() {
    return clone({
      records: [...this.records.entries()],
      conflicts: this.conflicts,
    });
  }

  static restoreForTest(snapshot) {
    if (!snapshot || typeof snapshot !== "object" ||
        !Array.isArray(snapshot.records) || !Array.isArray(snapshot.conflicts)) {
      fail("PROPOSAL_INTENT_SNAPSHOT_INVALID");
    }
    const restored = new InMemoryProposalIntentModel();
    for (const entry of snapshot.records) {
      if (!Array.isArray(entry) || entry.length !== 2) fail("PROPOSAL_INTENT_SNAPSHOT_INVALID");
      const [key, record] = entry;
      validateRequest(record?.request);
      if (key !== slotKey(record.request) ||
          !["RESERVED", "SIGNING", "UNKNOWN_OUTCOME", "SIGNED", "PUBLISHED", "CONFLICT"].includes(record.state) ||
          !(record.signatureDigest === null || HASH.test(record.signatureDigest)) ||
          !Number.isSafeInteger(record.publicationCount) || record.publicationCount < 0) {
        fail("PROPOSAL_INTENT_SNAPSHOT_INVALID");
      }
      if (restored.records.has(key)) fail("PROPOSAL_INTENT_SNAPSHOT_INVALID");
      restored.records.set(key, clone(record));
    }
    restored.conflicts = clone(snapshot.conflicts);
    return restored;
  }

  #requireExact(request) {
    validateRequest(request);
    const record = this.records.get(slotKey(request));
    if (!record) fail("PROPOSAL_INTENT_NOT_FOUND");
    if (!sameRequest(record, request)) fail("PROPOSAL_INTENT_RECONCILIATION_CONFLICT");
    if (record.state === "CONFLICT") fail("PROPOSAL_INTENT_QUARANTINED");
    return record;
  }
}
