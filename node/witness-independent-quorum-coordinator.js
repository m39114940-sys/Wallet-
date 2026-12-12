// Signer-side quorum collection for four independently operated Witness authorities.
// Each authority must commit its own durable transition before returning its own signed receipt.
// This module does not provide authority storage, HTTPS transport, or production key custody.
import { createHash } from "node:crypto";
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";

const HASH = /^[0-9a-f]{64}$/;
const OPERATION_ID = /^[0-9a-f]{64}$/;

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
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      !OPERATION_ID.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      typeof operation.chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operation.chainId) ||
      typeof operation.validatorPublicKey !== "string" || !HASH.test(operation.validatorPublicKey) ||
      typeof operation.signerInstanceId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operation.signerInstanceId) ||
      !["proposal", "prevote", "precommit"].includes(operation.operationType) ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !HASH.test(operation.messageDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1) {
    fail("WITNESS_QUORUM_OPERATION_INVALID");
  }
  const calculated = createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1", operation.chainId, operation.validatorPublicKey,
    operation.signerInstanceId, operation.operationId, operation.operationType,
    operation.consensusHeight, operation.consensusRound, operation.messageDigest, operation.fenceEpoch,
  ]), "utf8").digest("hex");
  if (calculated !== operation.requestDigest) fail("WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
}

function assertAuthorityResponse(authority, response, operationType) {
  const receipt = response?.receipt;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      receipt.payload?.authorityId !== authority.authorityId ||
      receipt.payload?.operationType !== operationType) {
    fail("WITNESS_AUTHORITY_RESPONSE_IDENTITY_MISMATCH");
  }
  return receipt;
}

async function collect(authorities, method, request, operationType, authoritySet, expected, verifyQuorum) {
  const outcomes = await Promise.all(authorities.map(async (authority) => {
    try {
      const response = await authority[method](request);
      return { authority, receipt: assertAuthorityResponse(authority, response, operationType) };
    } catch (error) {
      return { authority, error };
    }
  }));
  const returned = outcomes.filter((item) => item.receipt);
  // A response with malformed identity/type is not an availability failure. It is
  // positive evidence of a misconfigured or hostile endpoint and must halt signing.
  const malformed = outcomes.find((item) => item.error?.code === "WITNESS_AUTHORITY_RESPONSE_IDENTITY_MISMATCH");
  if (malformed) throw malformed.error;
  if (returned.length < 3) fail("WITNESS_QUORUM_NOT_REACHED");
  const receipts = returned.map((item) => item.receipt);
  const quorum = verifyQuorum({ receipts, authoritySet, expected });
  if (quorum.matchingReceipts < 3 || quorum.authorityIds.length !== quorum.matchingReceipts) {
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

export function createIndependentWitnessQuorumCoordinator({
  authoritySet,
  authorities,
  verifyQuorum = verifyWitnessReceiptQuorum,
  persistCheckpoint,
  loadCheckpoint,
}) {
  validateAuthoritySet(authoritySet, authorities);
  if (typeof verifyQuorum !== "function" || typeof persistCheckpoint !== "function" ||
      typeof loadCheckpoint !== "function") {
    throw new TypeError("receipt verifier and durable signer checkpoint read/write callbacks are required");
  }
  const clients = Object.freeze(authorities.slice());

  async function commitIntent({ operation, expectedReceipt }) {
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
    await persistCheckpoint(Object.freeze({
      phase: "INTENT_SUBMITTING",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      authoritySetVersion: authoritySet.version,
    }));
    const certificate = await collect(
      clients, "commitIntent", { operation }, "INTENT",
      authoritySet, expectedReceipt, verifyQuorum,
    );
    await persistCheckpoint(Object.freeze({
      phase: "INTENT_QUORUM_COMMITTED",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      authoritySetVersion: authoritySet.version,
      authorityIds: certificate.authorityIds,
    }));
    return certificate;
  }

  async function commitResult({ operation, signature, expectedReceipt }) {
    validateOperation(operation);
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
      fail("WITNESS_SIGNATURE_INVALID");
    }
    const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
    if (!expectedReceipt || expectedReceipt.operationType !== "SIGNATURE_RESULT" ||
        expectedReceipt.operationId !== operation.operationId ||
        expectedReceipt.requestDigest !== operation.requestDigest ||
        expectedReceipt.chainId !== operation.chainId ||
        expectedReceipt.validatorPublicKey !== operation.validatorPublicKey ||
        expectedReceipt.signerInstanceId !== operation.signerInstanceId ||
        expectedReceipt.fenceEpoch !== operation.fenceEpoch ||
        expectedReceipt.resultDigest !== resultDigest ||
        expectedReceipt.terminalStatus !== "COMMITTED") {
// Signer-side quorum collection for four independently operated Witness authorities.
// Each authority must commit its own durable transition before returning its own signed receipt.
// This module does not provide authority storage, HTTPS transport, or production key custody.
import { createHash } from "node:crypto";
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";

const HASH = /^[0-9a-f]{64}$/;
const OPERATION_ID = /^[0-9a-f]{64}$/;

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
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      !OPERATION_ID.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      typeof operation.chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operation.chainId) ||
      typeof operation.validatorPublicKey !== "string" || !HASH.test(operation.validatorPublicKey) ||
      typeof operation.signerInstanceId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operation.signerInstanceId) ||
      !["proposal", "prevote", "precommit"].includes(operation.operationType) ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !HASH.test(operation.messageDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1) {
    fail("WITNESS_QUORUM_OPERATION_INVALID");
  }
  const calculated = createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1", operation.chainId, operation.validatorPublicKey,
    operation.signerInstanceId, operation.operationId, operation.operationType,
    operation.consensusHeight, operation.consensusRound, operation.messageDigest, operation.fenceEpoch,
  ]), "utf8").digest("hex");
  if (calculated !== operation.requestDigest) fail("WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
}

function assertAuthorityResponse(authority, response, operationType) {
  const receipt = response?.receipt;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      receipt.payload?.authorityId !== authority.authorityId ||
      receipt.payload?.operationType !== operationType) {
    fail("WITNESS_AUTHORITY_RESPONSE_IDENTITY_MISMATCH");
  }
  return receipt;
}

async function collect(authorities, method, request, operationType, authoritySet, expected, verifyQuorum) {
  const outcomes = await Promise.all(authorities.map(async (authority) => {
    try {
      const response = await authority[method](request);
      return { authority, receipt: assertAuthorityResponse(authority, response, operationType) };
    } catch (error) {
      return { authority, error };
    }
  }));
  const returned = outcomes.filter((item) => item.receipt);
  // A response with malformed identity/type is not an availability failure. It is
  // positive evidence of a misconfigured or hostile endpoint and must halt signing.
  const malformed = outcomes.find((item) => item.error?.code === "WITNESS_AUTHORITY_RESPONSE_IDENTITY_MISMATCH");
  if (malformed) throw malformed.error;
  if (returned.length < 3) fail("WITNESS_QUORUM_NOT_REACHED");
  const receipts = returned.map((item) => item.receipt);
  const quorum = verifyQuorum({ receipts, authoritySet, expected });
  if (quorum.matchingReceipts < 3 || quorum.authorityIds.length !== quorum.matchingReceipts) {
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

export function createIndependentWitnessQuorumCoordinator({
  authoritySet,
  authorities,
  verifyQuorum = verifyWitnessReceiptQuorum,
  persistCheckpoint,
  loadCheckpoint,
}) {
  validateAuthoritySet(authoritySet, authorities);
  if (typeof verifyQuorum !== "function" || typeof persistCheckpoint !== "function" ||
      typeof loadCheckpoint !== "function") {
    throw new TypeError("receipt verifier and durable signer checkpoint read/write callbacks are required");
  }
  const clients = Object.freeze(authorities.slice());

  async function commitIntent({ operation, expectedReceipt }) {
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
    await persistCheckpoint(Object.freeze({
      phase: "INTENT_SUBMITTING",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      authoritySetVersion: authoritySet.version,
    }));
    const certificate = await collect(
      clients, "commitIntent", { operation }, "INTENT",
      authoritySet, expectedReceipt, verifyQuorum,
    );
    await persistCheckpoint(Object.freeze({
      phase: "INTENT_QUORUM_COMMITTED",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      authoritySetVersion: authoritySet.version,
      authorityIds: certificate.authorityIds,
    }));
    return certificate;
  }

  async function commitResult({ operation, signature, expectedReceipt }) {
    validateOperation(operation);
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
      fail("WITNESS_SIGNATURE_INVALID");
    }
    const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
    if (!expectedReceipt || expectedReceipt.operationType !== "SIGNATURE_RESULT" ||
        expectedReceipt.operationId !== operation.operationId ||
        expectedReceipt.requestDigest !== operation.requestDigest ||
        expectedReceipt.chainId !== operation.chainId ||
        expectedReceipt.validatorPublicKey !== operation.validatorPublicKey ||
        expectedReceipt.signerInstanceId !== operation.signerInstanceId ||
        expectedReceipt.fenceEpoch !== operation.fenceEpoch ||
        expectedReceipt.resultDigest !== resultDigest ||
        expectedReceipt.terminalStatus !== "COMMITTED") {

    await persistCheckpoint(Object.freeze({
      phase: "RESULT_SUBMITTING",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      resultDigest,
      authoritySetVersion: authoritySet.version,
    }));
    const certificate = await collect(
      clients, "commitResult", { operation, signature, resultDigest }, "SIGNATURE_RESULT",
      authoritySet, expectedReceipt, verifyQuorum,
    );
    await persistCheckpoint(Object.freeze({
      phase: "RESULT_QUORUM_COMMITTED",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      resultDigest,
      authoritySetVersion: authoritySet.version,
      authorityIds: certificate.authorityIds,
    }));
    return certificate;
  }

  return Object.freeze({ commitIntent, commitResult });
}
