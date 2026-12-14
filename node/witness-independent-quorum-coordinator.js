// Signer-side quorum collection for four independently operated Witness authorities.
// Each authority commits its own durable transition before returning its own signed receipt.
// This module does not provide authority storage, HTTPS transport, or production key custody.
import { createHash } from "node:crypto";
import { clonePlainData, readOwnDataProperties, readOwnDataProperty, readDataMethod } from "./witness-safe-record.js";
import { canonicalizeWitnessReceiptPayload, verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";
import { deriveWitnessResultReceiptExpectation } from "./witness-authority-transition-expectation.js";
import { assertVerifiedWitnessV2IntentAuthorization } from "./witness-v2-intent-authorization.js";
import { assertVerifiedWitnessV2ResultAuthorization } from "./witness-v2-result-authorization.js";

const HASH = /^[0-9a-f]{64}$/;
const OPERATION_ID = /^[0-9a-f]{64}$/;
const TRANSIENT_AUTHORITY_FAILURES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH",
  "ENETUNREACH", "EAI_AGAIN", "WITNESS_UNAVAILABLE",
  "WITNESS_PRIMARY_UNAVAILABLE", "WITNESS_LOCAL_PRIMARY_UNAVAILABLE",
  "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateAuthoritySet(authoritySet, authorities) {
  if (!authoritySet || !Number.isSafeInteger(authoritySet.version) ||
      !Array.isArray(authoritySet.authorities) || authoritySet.authorities.length !== 4 ||
      !Array.isArray(authorities) || authorities.length !== 4) {
    throw new TypeError("exactly four pinned authorities and four independent clients are required");
  }
  const pinned = new Set(authoritySet.authorities.map((entry) => entry.authorityId));
  const clients = new Set();
  for (const authority of authorities) {
    if (!authority || typeof authority.authorityId !== "string" ||
        !pinned.has(authority.authorityId) || clients.has(authority.authorityId) ||
        typeof authority.commitIntent !== "function" ||
        typeof authority.commitResult !== "function") {
      throw new TypeError("each pinned authority requires one unique intent/result client");
    }
    clients.add(authority.authorityId);
  }
  if (clients.size !== 4) throw new TypeError("all four pinned authorities must be represented");
}

function validateOperation(operation) {
  const operationKeys = [
    "chainId", "validatorPublicKey", "signerInstanceId", "operationId",
    "requestDigest", "operationType", "consensusHeight", "consensusRound",
    "messageDigest", "fenceEpoch",
  ].sort().join("|");
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      Object.keys(operation).sort().join("|") !== operationKeys) {
    fail("WITNESS_QUORUM_OPERATION_INVALID");
  }
  if (!OPERATION_ID.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      typeof operation.chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operation.chainId) ||
      typeof operation.validatorPublicKey !== "string" || !HASH.test(operation.validatorPublicKey) ||
      typeof operation.signerInstanceId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(operation.signerInstanceId) ||
      !["proposal", "prevote", "precommit"].includes(operation.operationType) ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !HASH.test(operation.messageDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1) {
    fail("WITNESS_QUORUM_OPERATION_INVALID");
  }
  const calculated = createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1",
    operation.chainId,
    operation.validatorPublicKey,
    operation.signerInstanceId,
    operation.operationId,
    operation.operationType,
    operation.consensusHeight,
    operation.consensusRound,
    operation.messageDigest,
    operation.fenceEpoch,
  ]), "utf8").digest("hex");
  if (calculated !== operation.requestDigest) fail("WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
}

function snapshotObject(value, code) {
  try {
    const copy = clonePlainData(value, { code });
    if (!copy || typeof copy !== "object" || Array.isArray(copy) ||
        (Object.getPrototypeOf(copy) !== Object.prototype && Object.getPrototypeOf(copy) !== null)) fail(code);
    return copy;
  } catch {
    fail(code);
  }
}

function freezeReceipt(receipt) {
  const copy = snapshotObject(receipt, "WITNESS_AUTHORITY_RESPONSE_INVALID");
  if (!copy.payload || typeof copy.payload !== "object" || Array.isArray(copy.payload) ||
      Object.getPrototypeOf(copy.payload) !== Object.prototype) {
    fail("WITNESS_AUTHORITY_RESPONSE_INVALID");
  }
  Object.freeze(copy.payload);
  return Object.freeze(copy);
}

function assertAuthorityResponse(authority, response, operationType) {
  const safeResponse = snapshotObject(response, "WITNESS_AUTHORITY_RESPONSE_INVALID");
  const receipt = safeResponse.receipt;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      receipt.payload?.authorityId !== authority.authorityId ||
      receipt.payload?.operationType !== operationType) {
    fail("WITNESS_AUTHORITY_RESPONSE_IDENTITY_MISMATCH");
  }
  return freezeReceipt(receipt);
}

async function collect(authorities, method, request, operationType, authoritySet, expected) {
  const outcomes = await Promise.all(authorities.map(async (authority) => {
    try {
      const response = await authority[method](request);
      return { authority, receipt: assertAuthorityResponse(authority, response, operationType) };
    } catch (error) {
      return { authority, error };
    }
  }));
  // Only explicitly classified transport/availability failures may be
  // excluded from the 3-of-4 quorum. Identity, fence, phase, digest, database,
  // signature, and unknown errors are security-relevant and must halt the round.
  const fatal = outcomes.find((item) => item.error &&
    !TRANSIENT_AUTHORITY_FAILURES.has(item.error.code));
  if (fatal) throw fatal.error;
  const receipts = outcomes.filter((item) => item.receipt).map((item) => item.receipt);
  if (receipts.length < 3) fail("WITNESS_QUORUM_NOT_REACHED");

  // Verify every receipt that did arrive. In particular, never discard a valid
  // but conflicting fourth receipt just to keep a matching three-receipt subset.
  const quorum = verifyWitnessReceiptQuorum({ receipts, authoritySet, expected });
  if (quorum.matchingReceipts < 3 ||
      quorum.authorityIds.length !== quorum.matchingReceipts) {
    fail("WITNESS_QUORUM_NOT_REACHED");
  }
  return Object.freeze({
    authoritySetVersion: quorum.authoritySetVersion,
    authorityIds: quorum.authorityIds,
    matchingReceipts: quorum.matchingReceipts,
    threshold: 3,
    operationType,
    operationId: request.operation.operationId,
    receipts: Object.freeze(receipts),
  });
}

function validateCheckpointBinding(checkpoint, operation, authoritySetVersion) {
  if (checkpoint && (checkpoint.operationId !== operation.operationId ||
      checkpoint.requestDigest !== operation.requestDigest ||
      checkpoint.authoritySetVersion !== authoritySetVersion)) {
    fail("WITNESS_CHECKPOINT_OPERATION_CONFLICT");
  }
}

export function createIndependentWitnessQuorumCoordinator({
  authoritySet,
  authorities,
  persistCheckpoint,
  loadCheckpoint,
}) {
  // Snapshot the trust roots and client functions at construction. Later mutation
  // of caller-owned objects must not silently rotate authority keys or endpoints.
  const pinnedAuthoritySet = snapshotObject(authoritySet, "WITNESS_AUTHORITY_SET_INVALID");
  const clients = Object.freeze(authorities.map((authority) => Object.freeze({
    authorityId: readOwnDataProperty(authority, "authorityId", "WITNESS_AUTHORITY_CLIENT_INVALID"),
    commitIntent: readDataMethod(authority, "commitIntent"),
    commitResult: readDataMethod(authority, "commitResult"),
  })));
  validateAuthoritySet(pinnedAuthoritySet, clients);
  if (typeof persistCheckpoint !== "function" || typeof loadCheckpoint !== "function") {
    throw new TypeError("durable signer checkpoint read/write callbacks are required");
  }
  const pinnedAuthorityIds = new Set(pinnedAuthoritySet.authorities.map((entry) => entry.authorityId));
  const hasPinnedQuorumIds = (ids) => Array.isArray(ids) && ids.length >= 3 && ids.length <= 4 &&
    new Set(ids).size === ids.length && ids.every((id) => pinnedAuthorityIds.has(id));

  async function persistDurably(checkpoint) {
    const persisted = await persistCheckpoint(checkpoint);
    if (persisted !== true) fail("WITNESS_CHECKPOINT_NOT_DURABLE");
  }

  async function commitIntent(input) {
    const request = readOwnDataProperties(
      input, ["operation"], ["authorization", "expectedReceipt"], "WITNESS_QUORUM_INPUT_INVALID",
    );
    const operation = snapshotObject(request.operation, "WITNESS_QUORUM_OPERATION_INVALID");
    assertVerifiedWitnessV2IntentAuthorization({
      authorization: request.authorization,
      operation,
      expectedReceipt: request.expectedReceipt,
      authoritySetVersion: pinnedAuthoritySet.version,
    });
    const expectedReceipt = snapshotObject(request.expectedReceipt, "WITNESS_INTENT_EXPECTATION_INVALID");
    validateOperation(operation);
    if (!expectedReceipt || expectedReceipt.operationType !== "INTENT" ||
        expectedReceipt.operationId !== operation.operationId ||
        expectedReceipt.requestDigest !== operation.requestDigest ||
        expectedReceipt.chainId !== operation.chainId ||
        expectedReceipt.validatorPublicKey !== operation.validatorPublicKey ||
        expectedReceipt.signerInstanceId !== operation.signerInstanceId ||
        expectedReceipt.fenceEpoch !== operation.fenceEpoch ||
        expectedReceipt.terminalStatus !== "COMMITTED") {
      fail("WITNESS_INTENT_EXPECTATION_INVALID");
    }
    const loadedPrior = await loadCheckpoint(operation.operationId);
    const prior = loadedPrior === null || loadedPrior === undefined
      ? loadedPrior
      : snapshotObject(loadedPrior, "WITNESS_CHECKPOINT_INVALID");
    validateCheckpointBinding(prior, operation, pinnedAuthoritySet.version);
    const intentAlreadyCommitted = prior &&
      ["INTENT_QUORUM_COMMITTED", "RESULT_SUBMITTING", "RESULT_QUORUM_COMMITTED"].includes(prior.phase);
    if (intentAlreadyCommitted) {
      if (!hasPinnedQuorumIds(prior.authorityIds)) {
        fail("WITNESS_CHECKPOINT_QUORUM_INVALID");
      }
      const storedIntentReceipts = prior.intentReceipts ?? prior.receipts;
      const verifiedStoredIntent = verifyWitnessReceiptQuorum({
        receipts: storedIntentReceipts,
        authoritySet: pinnedAuthoritySet,
        expected: expectedReceipt,
      });
      if (verifiedStoredIntent.authorityIds.join("|") !== prior.authorityIds.slice().sort().join("|")) {
        fail("WITNESS_CHECKPOINT_QUORUM_INVALID");
      }
    }
    if (!intentAlreadyCommitted) {
      await persistDurably(Object.freeze({
        phase: "INTENT_SUBMITTING",
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        authoritySetVersion: pinnedAuthoritySet.version,
      }));
    }
    const certificate = await collect(
      clients, "commitIntent", { operation }, "INTENT",
      pinnedAuthoritySet, expectedReceipt,
    );
    if (!intentAlreadyCommitted) {
      await persistDurably(Object.freeze({
        phase: "INTENT_QUORUM_COMMITTED",
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        authoritySetVersion: pinnedAuthoritySet.version,
        authorityIds: certificate.authorityIds,
        intentReceipts: certificate.receipts,
      }));
    }
    return certificate;
  }

  async function commitResult(input) {
    const request = readOwnDataProperties(
      input, ["operation", "signature"], ["authorization", "expectedReceipt"], "WITNESS_QUORUM_INPUT_INVALID",
    );
    const signature = request.signature;
    const operation = snapshotObject(request.operation, "WITNESS_QUORUM_OPERATION_INVALID");
    const signatureDigest = typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature)
      ? createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex")
      : null;
    assertVerifiedWitnessV2ResultAuthorization({
      authorization: request.authorization,
      operation,
      signatureDigest,
      expectedReceipt: request.expectedReceipt,
      authoritySetVersion: pinnedAuthoritySet.version,
    });
    validateOperation(operation);
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
      fail("WITNESS_SIGNATURE_INVALID");
    }
    const resultDigest = createHash("sha256")
      .update(Buffer.from(signature, "hex"))
      .digest("hex");
    const loadedPrior = await loadCheckpoint(operation.operationId);
    const prior = loadedPrior === null || loadedPrior === undefined
      ? loadedPrior
      : snapshotObject(loadedPrior, "WITNESS_CHECKPOINT_INVALID");
    validateCheckpointBinding(prior, operation, pinnedAuthoritySet.version);
    const allowedPrior = prior && (
      prior.phase === "INTENT_QUORUM_COMMITTED" ||
      (prior.phase === "KEY_INVOCATION_COMPLETED" &&
        prior.signatureDigest === resultDigest) ||
      ((prior.phase === "RESULT_SUBMITTING" || prior.phase === "RESULT_QUORUM_COMMITTED") &&
        prior.resultDigest === resultDigest)
    );
    if (!allowedPrior) fail("WITNESS_INTENT_QUORUM_REQUIRED");
    if (!hasPinnedQuorumIds(prior.authorityIds)) fail("WITNESS_CHECKPOINT_QUORUM_INVALID");
    const storedIntentReceipts = prior.intentReceipts ?? prior.receipts;
    const intentPayload = storedIntentReceipts?.[0]?.payload;
    if (!intentPayload) fail("WITNESS_INTENT_RECEIPTS_REQUIRED");
    const expectedIntent = {
      protocol: "SNN-WITNESS-RECEIPT-v1",
      authoritySetVersion: pinnedAuthoritySet.version,
      chainId: operation.chainId,
      validatorPublicKey: operation.validatorPublicKey,
      signerInstanceId: operation.signerInstanceId,
      operationType: "INTENT",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      previousGeneration: intentPayload.previousGeneration,
      resultingGeneration: intentPayload.resultingGeneration,
      previousJournalDigest: intentPayload.previousJournalDigest,
      resultingJournalDigest: intentPayload.resultingJournalDigest,
      resultDigest: null,
      fenceEpoch: operation.fenceEpoch,
      terminalStatus: "COMMITTED",
      resultCode: "INTENT_COMMITTED",
    };
    const verifiedIntent = verifyWitnessReceiptQuorum({
      receipts: storedIntentReceipts,
      authoritySet: pinnedAuthoritySet,
      expected: expectedIntent,
    });
    if (verifiedIntent.authorityIds.join("|") !== prior.authorityIds.slice().sort().join("|")) {
      fail("WITNESS_CHECKPOINT_QUORUM_INVALID");
    }
    // Derive RESULT from the cryptographically verified, persisted INTENT evidence
    // and exact signature bytes. A caller-provided expectation is never authoritative.
    const expectedReceipt = deriveWitnessResultReceiptExpectation({
      operation,
      intentExpectation: {
        ...expectedIntent,
        authoritySetVersion: pinnedAuthoritySet.version,
      },
      signature,
    });
    if (request.expectedReceipt !== undefined) {
      let supplied;
      try {
        supplied = snapshotObject(request.expectedReceipt, "WITNESS_RESULT_EXPECTATION_INVALID");
        if (!canonicalizeWitnessReceiptPayload(supplied).equals(
          canonicalizeWitnessReceiptPayload(expectedReceipt))) {
          fail("WITNESS_RESULT_EXPECTATION_INVALID");
        }
      } catch {
        fail("WITNESS_RESULT_EXPECTATION_INVALID");
      }
    }
    if (prior.phase === "RESULT_QUORUM_COMMITTED") {
      const verifiedResult = verifyWitnessReceiptQuorum({
        receipts: prior.resultReceipts,
        authoritySet: pinnedAuthoritySet,
        expected: expectedReceipt,
      });
      if (verifiedResult.authorityIds.join("|") !== prior.resultAuthorityIds?.slice().sort().join("|")) {
        fail("WITNESS_CHECKPOINT_QUORUM_INVALID");
      }
      // A committed RESULT is terminal for this operation. Re-verify the saved
      // certificate and return it; do not ask authorities to repeat the transition.
      return Object.freeze({
        authoritySetVersion: verifiedResult.authoritySetVersion,
        authorityIds: verifiedResult.authorityIds,
        matchingReceipts: verifiedResult.matchingReceipts,
        threshold: verifiedResult.threshold,
        operationType: "SIGNATURE_RESULT",
        operationId: operation.operationId,
        receipts: Object.freeze(prior.resultReceipts.slice()),
      });
    }
    if (prior.phase !== "RESULT_QUORUM_COMMITTED") {
      await persistDurably(Object.freeze({
        ...prior,
        phase: "RESULT_SUBMITTING",
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        resultDigest,
        authoritySetVersion: pinnedAuthoritySet.version,
        authorityIds: prior.authorityIds,
        intentReceipts: storedIntentReceipts,
      }));
    }
    const certificate = await collect(
      clients, "commitResult", { operation, signature, resultDigest }, "SIGNATURE_RESULT",
      pinnedAuthoritySet, expectedReceipt,
    );
    if (prior.phase !== "RESULT_QUORUM_COMMITTED") {
      await persistDurably(Object.freeze({
        ...prior,
        phase: "RESULT_QUORUM_COMMITTED",
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        resultDigest,
        authoritySetVersion: pinnedAuthoritySet.version,
        authorityIds: prior.authorityIds,
        resultAuthorityIds: certificate.authorityIds,
        intentReceipts: storedIntentReceipts,
        resultReceipts: certificate.receipts,
      }));
    }
    return certificate;
  }

  return Object.freeze({ commitIntent, commitResult });
}
