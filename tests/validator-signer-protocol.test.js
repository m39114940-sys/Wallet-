import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSignerRequest,
  createSignerResponse,
  validateSignerRequest,
  validateSignerResponse,
} from "../node/validator-signer-protocol.js";

const fields = {
  chainId: "snn-protocol-test",
  validator: "a".repeat(64),
  height: 12,
  round: 3,
  operation: "proposal",
  polkaRound: 1,
  targetHash: "b".repeat(64),
};

test("proposal request is canonical and independently validated", () => {
  const request = createSignerRequest(fields);
  assert.equal(validateSignerRequest(request, { chainId: fields.chainId, validator: fields.validator }).message,
    request.message);
  assert.match(request.requestId, /^[0-9a-f]{64}$/);
});

test("vote request supports the exact NIL target and omits proposal-only fields", () => {
  const request = createSignerRequest({
    chainId: fields.chainId, validator: fields.validator,
    height: 12, round: 3, operation: "prevote", targetHash: "nil",
  });
  assert.equal(Object.hasOwn(request, "polkaRound"), false);
  assert.equal(validateSignerRequest(request).targetHash, "nil");
});

test("unknown fields, wrong identity, and invalid ranges are rejected", () => {
  const request = createSignerRequest(fields);
  assert.throws(() => validateSignerRequest({ ...request, extra: true }), { code: "SIGNER_ENVELOPE_INVALID" });
  assert.throws(() => validateSignerRequest(request, { chainId: "other-chain" }), { code: "SIGNER_ENVELOPE_INVALID" });
  assert.throws(() => validateSignerRequest(request, { validator: "c".repeat(64) }), { code: "SIGNER_ENVELOPE_INVALID" });
  assert.throws(() => createSignerRequest({ ...fields, round: -1 }), { code: "SIGNER_ENVELOPE_INVALID" });
});

test("message and request id tampering are rejected", () => {
  const request = createSignerRequest(fields);
  assert.throws(() => validateSignerRequest({ ...request, message: "other-message" }), { code: "SIGNER_MESSAGE_MISMATCH" });
  assert.throws(() => validateSignerRequest({ ...request, requestId: "0".repeat(64) }), { code: "SIGNER_REQUEST_ID_MISMATCH" });
  assert.throws(() => validateSignerRequest({ ...request, targetHash: "c".repeat(64) }), { code: "SIGNER_MESSAGE_MISMATCH" });
});

test("proposal polka round must precede the proposal round", () => {
  assert.throws(() => createSignerRequest({ ...fields, polkaRound: 3 }), { code: "SIGNER_ENVELOPE_INVALID" });
  assert.throws(() => createSignerRequest({ ...fields, polkaRound: -2 }), { code: "SIGNER_ENVELOPE_INVALID" });
});

test("response is correlated to exact request and key identity", () => {
  const request = createSignerRequest(fields);
  const signature = "d".repeat(128);
  const response = createSignerResponse(request, signature);
  assert.equal(validateSignerResponse(response, request), signature);
  assert.throws(() => validateSignerResponse({ ...response, requestId: "0".repeat(64) }, request),
    { code: "SIGNER_RESPONSE_INVALID" });
  assert.throws(() => validateSignerResponse({ ...response, validator: "c".repeat(64) }, request),
    { code: "SIGNER_RESPONSE_INVALID" });
  assert.throws(() => validateSignerResponse({ ...response, extra: true }, request),
    { code: "SIGNER_RESPONSE_INVALID" });
  assert.throws(() => validateSignerResponse(response, { ...request, targetHash: "c".repeat(64) }),
    { code: "SIGNER_MESSAGE_MISMATCH" });
});
