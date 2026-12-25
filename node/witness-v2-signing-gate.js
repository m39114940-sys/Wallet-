// Fail-closed signing gate that puts a Witness v2 quorum in front of the validator key provider.
//
// The Witness v2 stack already verifies fresh 3-of-4 authority authorizations, but nothing yet
// forces a signature to pass through them: the signer still reaches its journal through the legacy
// single-witness path. This gate is the enforcement seam. It sits where the signer would otherwise
// call the journal, and a message is signed only when all of the following hold:
//
//   1. exactly one operation is open, and it was opened with a fixed operationId;
//   2. both the intent and the result authorization for that operation were verified, which is
//      what makes the quorum fresh and 3-of-4 rather than a cached or partial one;
//   3. the message digest being signed is the digest the operation committed to, so all signing
//      stages stay bound to one operationId;
//   4. no earlier operation is left with an unknown outcome. While one is unresolved every new
//      operation is refused, so the signer cannot start an alternative operation to work around a
//      missing answer.
//
// The gate holds no key and calls no provider itself: it delegates to the journal, which keeps
// its own anti-equivocation journal. Verification functions are injected so the gate can be tested
// without four live authorities, and they default to the real Witness v2 assertions.
import { createHash } from "node:crypto";
import { assertVerifiedWitnessV2IntentAuthorization } from "./witness-v2-intent-authorization.js";
import { assertVerifiedWitnessV2ResultAuthorization } from "./witness-v2-result-authorization.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OPERATION_TYPES = ["proposal", "prevote", "precommit"];
const OUTCOMES = ["signed", "not-signed"];

export class WitnessV2GateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WitnessV2GateError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new WitnessV2GateError(code, message);
}

function validateOperation(operation) {
  if (operation === null || typeof operation !== "object" || Array.isArray(operation)) {
    fail("WITNESS_GATE_OPERATION_INVALID", "Signing operation must be a plain data object.");
  }
  if (Object.getPrototypeOf(operation) !== Object.prototype && Object.getPrototypeOf(operation) !== null) {
    fail("WITNESS_GATE_OPERATION_INVALID", "Signing operation prototype is not permitted.");
  }
  const expected = [
    "chainId", "validatorPublicKey", "signerInstanceId", "operationId",
    "requestDigest", "operationType", "consensusHeight", "consensusRound",
    "messageDigest", "fenceEpoch",
  ].sort().join("|");
  if (Object.keys(operation).sort().join("|") !== expected) {
    fail("WITNESS_GATE_OPERATION_INVALID", "Signing operation fields are missing or unexpected.");
  }
  if (!ID.test(operation.chainId ?? "") ||
      !HASH.test(operation.validatorPublicKey ?? "") ||
      !ID.test(operation.signerInstanceId ?? "") ||
      !HASH.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      !OPERATION_TYPES.includes(operation.operationType) ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !HASH.test(operation.messageDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1) {
    fail("WITNESS_GATE_OPERATION_INVALID", "Signing operation values are malformed.");
  }
  return Object.freeze({
    chainId: operation.chainId,
    validatorPublicKey: operation.validatorPublicKey,
    signerInstanceId: operation.signerInstanceId,
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    operationType: operation.operationType,
    consensusHeight: operation.consensusHeight,
    consensusRound: operation.consensusRound,
    messageDigest: operation.messageDigest,
    fenceEpoch: operation.fenceEpoch,
  });
}

function bindAuthorization(value, operationId) {
  if (value && typeof value === "object" && typeof value.operationId === "string" &&
      value.operationId !== operationId) {
    fail("WITNESS_GATE_AUTHORIZATION_MISMATCH", "Authorization belongs to a different operation.");
  }
}

export class WitnessV2SigningGate {
  constructor({
    journal,
    verifyIntentAuthorization = assertVerifiedWitnessV2IntentAuthorization,
    verifyResultAuthorization = assertVerifiedWitnessV2ResultAuthorization,
  } = {}) {
    if (journal === null || typeof journal !== "object" || typeof journal.sign !== "function") {
      throw new TypeError("Witness v2 gate requires the signer journal");
    }
    if (typeof verifyIntentAuthorization !== "function" || typeof verifyResultAuthorization !== "function") {
      throw new TypeError("Witness v2 gate requires both authorization verifiers");
    }
    this.journal = journal;
    this.verifyIntentAuthorization = verifyIntentAuthorization;
    this.verifyResultAuthorization = verifyResultAuthorization;
    this.operations = new Map();
    this.active = null;
    this.unresolved = null;
  }

  open(operation) {
    const record = validateOperation(operation);
    if (this.unresolved !== null) {
      fail("WITNESS_GATE_PREVIOUS_OPERATION_UNRESOLVED", "The previous signing operation has an unknown outcome.");
    }
    if (this.active !== null) {
      fail("WITNESS_GATE_OPERATION_IN_PROGRESS", "Another signing operation is already open.");
    }
    if (this.operations.has(record.operationId)) {
      fail("WITNESS_GATE_OPERATION_REUSED", "Signing operation identifier was already used.");
    }
    this.operations.set(record.operationId, {
      operation: record,
      intent: null,
      result: null,
      state: "open",
    });
    this.active = record.operationId;
    return record;
  }

  // Both authorizations must verify before the gate will let a message reach the key provider.
  authorize(operationId, { intent, result } = {}) {
    const record = this.operations.get(operationId);
    if (!record) fail("WITNESS_GATE_OPERATION_UNKNOWN", "Signing operation is not open.");
    if (record.state !== "open") fail("WITNESS_GATE_OPERATION_CLOSED", "Signing operation is no longer open.");
    try {
      this.verifyIntentAuthorization(intent);
      this.verifyResultAuthorization(result);
    } catch (error) {
      if (error instanceof WitnessV2GateError) throw error;
      fail("WITNESS_GATE_QUORUM_UNVERIFIED", "Witness quorum authorization did not verify.");
    }
    bindAuthorization(intent, operationId);
    bindAuthorization(result, operationId);
    record.intent = intent;
    record.result = result;
    return Object.freeze({ operationId, authorized: true });
  }

  async sign(message) {
    const operationId = this.active;
    if (operationId === null) fail("WITNESS_GATE_NO_OPERATION", "No signing operation is open.");
    const record = this.operations.get(operationId);
    if (!record) fail("WITNESS_GATE_OPERATION_UNKNOWN", "Signing operation is not open.");
    if (record.intent === null || record.result === null) {
      fail("WITNESS_GATE_QUORUM_INCOMPLETE", "Witness quorum has not been verified for this operation.");
    }
    const digest = createHash("sha256").update(String(message)).digest("hex");
    if (digest !== record.operation.messageDigest) {
      fail("WITNESS_GATE_MESSAGE_MISMATCH", "Message does not match the operation the quorum authorized.");
    }

    this.active = null;
    try {
      const signature = await this.journal.sign(message);
      record.state = "signed";
      return signature;
    } catch (error) {
      // Only an outcome that is genuinely unknown poisons the gate. Deterministic
      // refusals (anti-equivocation conflict, height/round regression, corrupt or
      // stale journal, malformed input, ...) are final: no signature was produced,
      // so the gate must not block later operations waiting for reconciliation.
      const code = error?.code;
      const unknownOutcome =
        code === "SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN" ||
        code === "SIGNER_JOURNAL_STORAGE_FAULT" ||
        code === undefined || code === null;
      if (unknownOutcome) {
        record.state = "unresolved";
        this.unresolved = operationId;
      } else {
        record.state = "refused";
      }
      throw error;
    }
  }

  // Called only by startup reconciliation, once the durable journal states what actually happened.
  resolve(operationId, outcome) {
    const record = this.operations.get(operationId);
    if (!record) fail("WITNESS_GATE_OPERATION_UNKNOWN", "Signing operation is unknown.");
    if (record.state !== "unresolved") {
      fail("WITNESS_GATE_OPERATION_NOT_UNRESOLVED", "Only an unresolved operation can be resolved.");
    }
    if (!OUTCOMES.includes(outcome)) fail("WITNESS_GATE_OUTCOME_INVALID", "Outcome is not recognised.");
    record.state = outcome;
    if (this.unresolved === operationId) this.unresolved = null;
    return Object.freeze({ operationId, outcome });
  }

  historySnapshot(request) {
    if (typeof this.journal.historySnapshot !== "function") {
      fail("WITNESS_GATE_HISTORY_UNAVAILABLE", "Signer journal does not expose history.");
    }
    return this.journal.historySnapshot(request);
  }

  status() {
    return Object.freeze({
      active: this.active,
      unresolved: this.unresolved,
      operations: this.operations.size,
    });
  }
}
