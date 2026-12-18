// Explicit composition of the Witness v2 INTENT and key/RESULT gates.
// This is a library-level pipeline only: it does not wire the production CLI,
// remote signer service, durable storage backend, or key-provider deployment.
import { clonePlainData, readOwnDataProperties, readDataMethod } from "./witness-safe-record.js";

const OPERATION_ID = /^[0-9a-f]{64}$/;
const RESUMABLE_PHASES = new Set([
  "INTENT_QUORUM_COMMITTED",
  "KEY_INVOCATION_SUBMITTING",
  "KEY_INVOCATION_OUTCOME_UNKNOWN",
  "KEY_INVOCATION_COMPLETED",
  "RESULT_SUBMITTING",
  "RESULT_QUORUM_COMMITTED",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function snapshotOperation(value) {
  const operation = clonePlainData(value, { code: "WITNESS_V2_OPERATION_INVALID" });
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      !OPERATION_ID.test(operation.operationId ?? "")) {
    fail("WITNESS_V2_OPERATION_INVALID");
  }
  return operation;
}

function sameOperation(left, right) {
  return left && right &&
    left.chainId === right.chainId &&
    left.validatorPublicKey === right.validatorPublicKey &&
    left.signerInstanceId === right.signerInstanceId &&
    left.operationId === right.operationId &&
    left.requestDigest === right.requestDigest &&
    left.operationType === right.operationType &&
    left.consensusHeight === right.consensusHeight &&
    left.consensusRound === right.consensusRound &&
    left.messageDigest === right.messageDigest &&
    left.fenceEpoch === right.fenceEpoch;
}

export function createWitnessV2SigningPipeline({
  intentAuthorization,
  keyInvocation,
  loadOperationCheckpoint,
}) {
  let authorizeIntent;
  let invokeKey;
  try {
    authorizeIntent = readDataMethod(intentAuthorization, "authorizeIntent");
    invokeKey = readDataMethod(keyInvocation, "invoke");
  } catch {
    throw new TypeError("Witness v2 intent authorization, key invocation, and checkpoint reader are required");
  }
  if (typeof loadOperationCheckpoint !== "function") {
    throw new TypeError("Witness v2 durable operation checkpoint reader is required");
  }

  return Object.freeze({
    async sign(input) {
      const request = readOwnDataProperties(
        input, ["operation", "message"], [], "WITNESS_V2_SIGNING_REQUEST_INVALID",
      );
      const operation = snapshotOperation(request.operation);
      if (typeof request.message !== "string") fail("WITNESS_V2_MESSAGE_INVALID");

      let loaded = await loadOperationCheckpoint(operation.operationId);
      let prior = loaded === null || loaded === undefined
        ? null
        : clonePlainData(loaded, { code: "WITNESS_V2_OPERATION_CHECKPOINT_INVALID" });

      if (prior === null) {
        // INTENT authorization allocates/persists the stable operation before
        // network activity. It must complete before the key gate is entered.
        await authorizeIntent({ operation });
        loaded = await loadOperationCheckpoint(operation.operationId);
        if (loaded === null || loaded === undefined) {
          fail("WITNESS_V2_INTENT_CHECKPOINT_MISSING");
        }
        prior = clonePlainData(loaded, { code: "WITNESS_V2_OPERATION_CHECKPOINT_INVALID" });
        if (prior.phase !== "INTENT_QUORUM_COMMITTED" ||
            !sameOperation(prior.operation, operation)) {
          fail("WITNESS_V2_INTENT_CHECKPOINT_INVALID");
        }
      } else {
        if (!sameOperation(prior.operation, operation)) {
          fail("WITNESS_V2_OPERATION_CHECKPOINT_CONFLICT");
        }
        if (prior.phase === "OPERATION_CREATED") {
          // A crash during reservations/preflight is an ambiguous operation.
          // Do not allocate a replacement ID or pretend this pipeline can
          // reconstruct the authority-side state.
          fail("WITNESS_V2_INTENT_RECOVERY_REQUIRED");
        }
        if (!RESUMABLE_PHASES.has(prior.phase)) {
          fail("WITNESS_V2_OPERATION_CHECKPOINT_PHASE_INVALID");
        }
      }

      // The key gate re-verifies the saved INTENT receipt quorum, persists its
      // pre-invocation marker, invokes the provider, persists the exact result,
      // obtains RESULT quorum, and withholds the signature on any failure.
      return invokeKey({ operation, message: request.message });
    },
  });
}
