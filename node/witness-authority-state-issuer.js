// Authority-local signer for challenge-bound Witness state statements.
// The caller must provide one atomic authoritative-primary snapshot-and-sequence
// operation. Reading state and allocating its freshness sequence separately creates
// a race in which stale state can receive a fresh sequence.
import { sign as signEd25519 } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "./witness-authority-receipts.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DOMAIN = Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n", "utf8");

function fail(code) { const error = new Error(code); error.code = code; throw error; }

function validateRequest(request, authoritySetVersion) {
  const required = ["challenge", "chainId", "validatorPublicKey", "signerInstanceId", "consensusHeight", "consensusRound", "consensusOperationType", "operationId", "requestDigest"];
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).sort().join("|") !== required.slice().sort().join("|") ||
      !HASH.test(request.challenge ?? "") || !ID.test(request.chainId ?? "") ||
      !HASH.test(request.validatorPublicKey ?? "") || !ID.test(request.signerInstanceId ?? "") ||
      !Number.isSafeInteger(request.consensusHeight) || request.consensusHeight < 1 ||
      !Number.isSafeInteger(request.consensusRound) || request.consensusRound < 0 ||
      !["proposal", "prevote", "precommit"].includes(request.consensusOperationType) ||
      !HASH.test(request.operationId ?? "") || !HASH.test(request.requestDigest ?? "") ||
      !Number.isSafeInteger(authoritySetVersion) || authoritySetVersion < 1) {
    fail("WITNESS_AUTHORITY_STATE_REQUEST_INVALID");
  }
}

export function createWitnessAuthorityStateIssuer({
  authorityId, keyId, authoritySetVersion, privateKey, readAndAllocateStatementSequence,
}) {
  if (!ID.test(authorityId ?? "") || !ID.test(keyId ?? "") ||
      !Number.isSafeInteger(authoritySetVersion) || authoritySetVersion < 1 ||
      !privateKey || typeof readAndAllocateStatementSequence !== "function") {
    throw new TypeError("authority identity, signing key, and atomic authoritative snapshot/sequence allocator are required");
  }

  return Object.freeze({
    async issue(request) {
      validateRequest(request, authoritySetVersion);
      // Read state and allocate its monotonic sequence under one authority-local
      // transaction/snapshot. The callback must lock the validator state, read the
      // matching operation and audit checkpoint, increment the sequence on the same
      // writable primary, then commit before returning. A replica is never a fallback.
      const snapshot = await readAndAllocateStatementSequence(Object.freeze({
        chainId: request.chainId,
        validatorPublicKey: request.validatorPublicKey,
        signerInstanceId: request.signerInstanceId,
        operationId: request.operationId,
        requestDigest: request.requestDigest,
        consensusHeight: request.consensusHeight,
        consensusRound: request.consensusRound,
        consensusOperationType: request.consensusOperationType,
      }));
      const state = snapshot?.state;
      const statementSequence = snapshot?.statementSequence;
      if (!state || typeof state !== "object" || Array.isArray(state) ||
          state.chainId !== request.chainId ||
          state.validatorPublicKey !== request.validatorPublicKey ||
          state.signerInstanceId !== request.signerInstanceId ||
          state.operationId !== request.operationId ||
          state.requestDigest !== request.requestDigest ||
          state.consensusHeight !== request.consensusHeight ||
          state.consensusRound !== request.consensusRound ||
          state.consensusOperationType !== request.consensusOperationType ||
          !Number.isSafeInteger(state.generation) || state.generation < 0 ||
          !HASH.test(state.journalDigest ?? "") ||
          !Number.isSafeInteger(state.fenceEpoch) || state.fenceEpoch < 1 ||
          !["ACTIVE", "FENCED", "QUARANTINED"].includes(state.signerStatus) ||
          !["ABSENT", "RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED", "REJECTED"].includes(state.operationPhase) ||
          !(state.resultDigest === null || HASH.test(state.resultDigest)) ||
          (state.operationPhase === "RESULT_COMMITTED" && !HASH.test(state.resultDigest ?? "")) ||
          (state.operationPhase !== "RESULT_COMMITTED" && state.resultDigest !== null) ||
          typeof state.auditCheckpoint !== "string" || state.auditCheckpoint.length < 1 || state.auditCheckpoint.length > 256 ||
          typeof state.resultCode !== "string" || !/^[A-Z0-9_:-]{1,128}$/.test(state.resultCode)) {
        fail("WITNESS_AUTHORITY_STATE_BACKEND_INVALID");
      }
      // The sequence was allocated in the same durable transaction as the state
      // snapshot. A lost response consumes it; it must never be reused.
      if (!Number.isSafeInteger(statementSequence) || statementSequence < 1) {
        fail("WITNESS_AUTHORITY_SEQUENCE_ALLOCATION_INVALID");
      }
      const payload = Object.freeze({
        protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
        authoritySetVersion,
        authorityId,
        authorityKeyId: keyId,
        challenge: request.challenge,
        chainId: request.chainId,
        validatorPublicKey: request.validatorPublicKey,
        signerInstanceId: request.signerInstanceId,
        consensusHeight: request.consensusHeight,
        consensusRound: request.consensusRound,
        consensusOperationType: request.consensusOperationType,
        operationId: request.operationId,
        requestDigest: request.requestDigest,
        generation: state.generation,
        journalDigest: state.journalDigest,
        fenceEpoch: state.fenceEpoch,
        signerStatus: state.signerStatus,
        operationPhase: state.operationPhase,
        resultDigest: state.resultDigest,
        statementSequence,
        auditCheckpoint: state.auditCheckpoint,
        resultCode: state.resultCode,
      });
      const signature = signEd25519(null, Buffer.concat([
        DOMAIN, canonicalizeWitnessReceiptPayload(payload),
      ]), privateKey).toString("hex");
      return Object.freeze({ payload, signature });
    },
  });
}
