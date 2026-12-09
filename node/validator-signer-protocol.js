// Strict versioned protocol for the remote validator signer.
// This module is transport- and key-provider-agnostic. It never handles private key material.
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import { NIL, proposalMessage, voteMessage } from "../chain/core.js";

export const SIGNER_PROTOCOL_VERSION = 1;
export const SIGNER_OPERATIONS = Object.freeze(["proposal", "prevote", "precommit"]);
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  throw error;
};

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === [...keys].sort().join("|");
}

function semanticRequest(request) {
  const { requestId: _requestId, ...semantic } = request;
  return semantic;
}

export function signerMessageOf(fields) {
  if (!fields || typeof fields !== "object") fail("SIGNER_ENVELOPE_INVALID");
  const { chainId, height, round, operation, targetHash } = fields;
  if (operation === "proposal") {
    return proposalMessage(chainId, height, round, fields.polkaRound, targetHash);
  }
  return voteMessage(chainId, operation, height, round, targetHash);
}

export function createSignerRequest(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) fail("SIGNER_ENVELOPE_INVALID");
  const base = {
    version: SIGNER_PROTOCOL_VERSION,
    chainId: fields.chainId,
    validator: fields.validator,
    height: fields.height,
    round: fields.round,
    operation: fields.operation,
    ...(fields.operation === "proposal" ? { polkaRound: fields.polkaRound } : {}),
    targetHash: fields.targetHash,
  };
  const semantic = { ...base, message: signerMessageOf(base) };
  const request = { ...semantic, requestId: sha256Hex(canonicalJson(semantic)) };
  return validateSignerRequest(request);
}

export function validateSignerRequest(request, expected = {}) {
  const proposal = request?.operation === "proposal";
  const keys = proposal
    ? ["version", "requestId", "chainId", "validator", "height", "round", "operation", "polkaRound", "targetHash", "message"]
    : ["version", "requestId", "chainId", "validator", "height", "round", "operation", "targetHash", "message"];
  if (!exactKeys(request, keys) ||
      request.version !== SIGNER_PROTOCOL_VERSION ||
      typeof request.chainId !== "string" || !CHAIN_ID.test(request.chainId) ||
      typeof request.validator !== "string" || !HASH.test(request.validator) ||
      !Number.isSafeInteger(request.height) || request.height < 1 ||
      !Number.isSafeInteger(request.round) || request.round < 0 ||
      !SIGNER_OPERATIONS.includes(request.operation) ||
      (expected.chainId !== undefined && request.chainId !== expected.chainId) ||
      (expected.validator !== undefined && request.validator !== expected.validator)) {
    fail("SIGNER_ENVELOPE_INVALID");
  }
  if (proposal) {
    if (!Number.isSafeInteger(request.polkaRound) || request.polkaRound < -1 || request.polkaRound >= request.round ||
        typeof request.targetHash !== "string" || !HASH.test(request.targetHash)) {
      fail("SIGNER_ENVELOPE_INVALID");
    }
  } else if (request.targetHash !== NIL && (typeof request.targetHash !== "string" || !HASH.test(request.targetHash))) {
    fail("SIGNER_ENVELOPE_INVALID");
  }
  if (typeof request.message !== "string" || request.message.length < 1 || request.message.length > 4096 ||
      request.message !== signerMessageOf(request)) {
    fail("SIGNER_MESSAGE_MISMATCH");
  }
  const expectedId = sha256Hex(canonicalJson(semanticRequest(request)));
  if (typeof request.requestId !== "string" || !HASH.test(request.requestId) || request.requestId !== expectedId) {
    fail("SIGNER_REQUEST_ID_MISMATCH");
  }
  return { ...request };
}

export function createSignerResponse(request, signature) {
  validateSignerRequest(request);
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) fail("SIGNER_SIGNATURE_INVALID");
  return {
    version: SIGNER_PROTOCOL_VERSION,
    requestId: request.requestId,
    validator: request.validator,
    signature,
    outcome: "signed",
  };
}

export function validateSignerResponse(response, request) {
  // Treat the caller-supplied request as untrusted too: a correlated response
  // must never validate against a malformed or tampered request object.
  validateSignerRequest(request);
  if (!exactKeys(response, ["version", "requestId", "validator", "signature", "outcome"]) ||
      response.version !== SIGNER_PROTOCOL_VERSION ||
      response.requestId !== request.requestId ||
      response.validator !== request.validator ||
      response.outcome !== "signed" ||
      typeof response.signature !== "string" || !SIGNATURE.test(response.signature)) {
    fail("SIGNER_RESPONSE_INVALID");
  }
  return response.signature;
}
