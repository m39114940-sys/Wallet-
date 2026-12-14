// Fail-closed orchestration for the reservation -> signed preflight -> INTENT boundary.
// This deliberately stops before private-key invocation. It does not provide a
// rollback-resistant checkpoint backend or make the downstream coordinator production-ready.
import { deriveWitnessIntentReceiptExpectation } from "./witness-authority-transition-expectation.js";
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";
import { clonePlainData, readOwnDataProperties, readOwnDataProperty, readDataMethod } from "./witness-safe-record.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

// Only this module can mint the capability accepted by the quorum coordinator.
const VERIFIED_INTENT_AUTHORIZATIONS = new WeakSet();

export function assertVerifiedWitnessV2IntentAuthorization(input) {
  const request = readOwnDataProperties(
    input,
    ["authorization", "operation", "expectedReceipt", "authoritySetVersion"],
    [],
    "WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED",
  );
  const authorization = request.authorization;
  const operationId = readOwnDataProperty(request.operation, "operationId", "WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED");
  const requestDigest = readOwnDataProperty(request.operation, "requestDigest", "WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED");
  if (!authorization || typeof authorization !== "object" ||
      !VERIFIED_INTENT_AUTHORIZATIONS.has(authorization) ||
      authorization.operationId !== operationId ||
      authorization.requestDigest !== requestDigest ||
      authorization.authoritySetVersion !== request.authoritySetVersion ||
      authorization.expectedReceipt !== request.expectedReceipt) {
    fail("WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED");
  }
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateOperation(operation) {
  const operationKeys = [
    "chainId", "validatorPublicKey", "signerInstanceId", "operationId",
    "requestDigest", "operationType", "consensusHeight", "consensusRound",
    "messageDigest", "fenceEpoch",
  ].sort().join("|");
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      Object.keys(operation).sort().join("|") !== operationKeys) {
    fail("WITNESS_V2_OPERATION_INVALID");
  }
  if (!ID.test(operation.chainId ?? "") ||
      !HASH.test(operation.validatorPublicKey ?? "") ||
      !ID.test(operation.signerInstanceId ?? "") ||
      !HASH.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      !["proposal", "prevote", "precommit"].includes(operation.operationType) ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !HASH.test(operation.messageDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1) {
    fail("WITNESS_V2_OPERATION_INVALID");
  }
}

function snapshotOperation(operation) {
  const copy = clonePlainData(operation, { code: "WITNESS_V2_OPERATION_INVALID" });
  validateOperation(copy);
  return copy;
}

export function createWitnessV2IntentAuthorization({
  authoritySet,
  authorities,
  preflight,
  quorumCoordinator,
  loadOperationCheckpoint,
  persistOperationCheckpoint,
}) {
  const pinnedAuthoritySet = clonePlainData(authoritySet, { code: "WITNESS_AUTHORITY_SET_INVALID" });
  let preflightCall;
  let commitIntentCall;
  try {
    preflightCall = readDataMethod(preflight, "preflight");
    commitIntentCall = readDataMethod(quorumCoordinator, "commitIntent");
  } catch {
    throw new TypeError("four pinned authorities, preflight, quorum coordinator and durable checkpoint read/write callbacks are required");
  }
  if (!Number.isSafeInteger(pinnedAuthoritySet.version) ||
      !Array.isArray(pinnedAuthoritySet.authorities) || pinnedAuthoritySet.authorities.length !== 4 ||
      !Array.isArray(authorities) || authorities.length !== 4 ||
      typeof loadOperationCheckpoint !== "function" ||
      typeof persistOperationCheckpoint !== "function") {
    throw new TypeError("four pinned authorities, preflight, quorum coordinator and durable checkpoint read/write callbacks are required");
  }

  // Pin a defensive snapshot: caller mutation after construction must not rotate the
  // authority-set version or IDs underneath an in-flight authorization.
  const pinnedIds = pinnedAuthoritySet.authorities.map((entry) => entry.authorityId).sort();
  if (pinnedIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(pinnedIds).size !== 4) {
    throw new TypeError("authority set must contain four unique authority IDs");
  }
  const clientsById = new Map();
  for (const authority of authorities) {
    const authorityId = readOwnDataProperty(authority, "authorityId", "WITNESS_AUTHORITY_CLIENT_INVALID");
    if (!pinnedIds.includes(authorityId) || clientsById.has(authorityId)) {
      throw new TypeError("each pinned authority must expose one unique reserve client");
    }
    clientsById.set(authorityId, Object.freeze({
      authorityId,
      reserve: readDataMethod(authority, "reserve"),
    }));
  }
  if (clientsById.size !== 4) throw new TypeError("all four pinned authorities are required");
  const clients = Object.freeze(pinnedIds.map((id) => clientsById.get(id)));
  
  return Object.freeze({
    async authorizeIntent(input) {
      const request = readOwnDataProperties(
        input, ["operation"], ["expectedReceipt"], "WITNESS_V2_INTENT_REQUEST_INVALID",
      );
      const operation = snapshotOperation(request.operation);

      // Persist the stable operation identity before any network side effect.
      // The callback must be backed by a separately operated monotonic trust
      // anchor in production; an ordinary file or authority database is not enough.
      const prior = await loadOperationCheckpoint(operation.operationId);
      if (prior !== null && prior !== undefined) {
        fail("WITNESS_V2_OPERATION_ALREADY_EXISTS_REQUIRES_RECOVERY");
      }
      const createdCheckpoint = await persistOperationCheckpoint(Object.freeze({
        expected: null,
        next: Object.freeze({
          phase: "OPERATION_CREATED",
          operation,
          authoritySetVersion: pinnedAuthoritySet.version,
        }),
      }));
      if (createdCheckpoint !== true) fail("WITNESS_V2_OPERATION_CHECKPOINT_NOT_DURABLE");

      const reservations = await Promise.allSettled(clients.map(async (authority) =>
        clonePlainData(await authority.reserve(operation), { code: "WITNESS_V2_RESERVATION_INVALID" }),
      ));
      const reservationFailure = reservations.find((result) => {
        if (result.status !== "fulfilled") return true;
        const receipt = result.value;
        return !receipt || receipt.phase !== "RESERVED" ||
          receipt.chainId !== operation.chainId ||
          receipt.validatorPublicKey !== operation.validatorPublicKey ||
          receipt.signerInstanceId !== operation.signerInstanceId ||
          receipt.operationId !== operation.operationId ||
          receipt.operationType !== operation.operationType ||
          receipt.consensusHeight !== operation.consensusHeight ||
          receipt.consensusRound !== operation.consensusRound ||
          receipt.requestDigest !== operation.requestDigest ||
          receipt.messageDigest !== operation.messageDigest ||
          receipt.fenceEpoch !== operation.fenceEpoch;
      });
      if (reservationFailure) {
        fail("WITNESS_V2_ALL_AUTHORITY_RESERVATION_REQUIRED");
      }

      const preflightOperation = Object.freeze({
        chainId: operation.chainId,
        validatorPublicKey: operation.validatorPublicKey,
        signerInstanceId: operation.signerInstanceId,
        consensusHeight: operation.consensusHeight,
        consensusRound: operation.consensusRound,
        consensusOperationType: operation.operationType,
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
      });
      const result = await preflightCall(preflightOperation);
      const verifiedQuorum = readOwnDataProperty(result, "quorum", "WITNESS_V2_PREFLIGHT_RESULT_INVALID");
      // deriveWitnessIntentReceiptExpectation accepts only the exact quorum
      // object marked by the cryptographic preflight verifier after its
      // high-water checkpoint callback succeeds.
      const expectedReceipt = deriveWitnessIntentReceiptExpectation({
        operation,
        preflight: verifiedQuorum,
      });

      const authorization = Object.freeze({
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        authoritySetVersion: pinnedAuthoritySet.version,
        expectedReceipt,
      });
      VERIFIED_INTENT_AUTHORIZATIONS.add(authorization);
      const certificate = clonePlainData(await commitIntentCall({
        operation,
        expectedReceipt,
        authorization,
      }), { code: "WITNESS_V2_INTENT_CERTIFICATE_INVALID" });
      if (!certificate || certificate.threshold !== 3 ||
          !Number.isSafeInteger(certificate.matchingReceipts) ||
          certificate.matchingReceipts < 3 || certificate.matchingReceipts > 4 ||
          certificate.authoritySetVersion !== pinnedAuthoritySet.version ||
          certificate.operationId !== operation.operationId ||
          certificate.operationType !== "INTENT" ||
          !Array.isArray(certificate.authorityIds) ||
          certificate.authorityIds.length !== certificate.matchingReceipts ||
          new Set(certificate.authorityIds).size !== certificate.authorityIds.length ||
          certificate.authorityIds.some((id) => !pinnedIds.includes(id)) ||
          !Array.isArray(certificate.receipts) ||
          certificate.receipts.length !== certificate.matchingReceipts) {
        fail("WITNESS_V2_INTENT_CERTIFICATE_INVALID");
      }
      // Do not trust an injected coordinator's summary fields. Independently verify
      // the actual signed receipts against the exact expectation derived from the
      // verifier-marked preflight quorum and the pinned authority keys.
      const verifiedCertificate = verifyWitnessReceiptQuorum({
        receipts: certificate.receipts,
        authoritySet: pinnedAuthoritySet,
        expected: expectedReceipt,
      });
      if (verifiedCertificate.matchingReceipts !== certificate.matchingReceipts ||
          verifiedCertificate.authorityIds.join("|") !== certificate.authorityIds.slice().sort().join("|")) {
        fail("WITNESS_V2_INTENT_CERTIFICATE_INVALID");
      }

      // If this durable checkpoint fails, the caller must not invoke the key.
      // Recovery must inspect the same operation ID and never create a new one.
      const intentCheckpoint = await persistOperationCheckpoint(Object.freeze({
        expected: "OPERATION_CREATED",
        next: Object.freeze({
          phase: "INTENT_QUORUM_COMMITTED",
          operation,
          authoritySetVersion: pinnedAuthoritySet.version,
          authorityIds: certificate.authorityIds,
          receipts: certificate.receipts,
        }),
      }));
      if (intentCheckpoint !== true) fail("WITNESS_V2_INTENT_CHECKPOINT_NOT_DURABLE");
      return certificate;
    },
  });
}
