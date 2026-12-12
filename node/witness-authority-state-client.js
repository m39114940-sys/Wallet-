// Pinned mTLS client for one independently operated Witness authority state endpoint.
import { peerRequest } from "./tls.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const REQUEST_KEYS = [
  "challenge", "chainId", "validatorPublicKey", "signerInstanceId",
  "consensusHeight", "consensusRound", "consensusOperationType",
  "operationId", "requestDigest",
];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).sort().join("|") !== [...REQUEST_KEYS].sort().join("|") ||
      !HASH.test(request.challenge ?? "") || !ID.test(request.chainId ?? "") ||
      !HASH.test(request.validatorPublicKey ?? "") || !ID.test(request.signerInstanceId ?? "") ||
      !Number.isSafeInteger(request.consensusHeight) || request.consensusHeight < 1 ||
      !Number.isSafeInteger(request.consensusRound) || request.consensusRound < 0 ||
      !["proposal", "prevote", "precommit"].includes(request.consensusOperationType) ||
      !HASH.test(request.operationId ?? "") || !HASH.test(request.requestDigest ?? "")) {
    fail("WITNESS_AUTHORITY_STATE_REQUEST_INVALID");
  }
  return Object.freeze(structuredClone(request));
}

export function createRemoteWitnessAuthorityStateClient({
  endpoint,
  clientIdentity,
  serverFingerprint,
  timeoutMs = 3000,
  request = peerRequest,
}) {
  let url;
  try { url = new URL(endpoint); } catch {
    throw new TypeError("authority endpoint must be a valid HTTPS origin");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/" || !url.hostname) {
    throw new TypeError("authority endpoint must be an HTTPS origin without path, credentials, query, or fragment");
  }
  if (!clientIdentity || typeof clientIdentity.key !== "string" || !clientIdentity.key ||
      typeof clientIdentity.cert !== "string" || !clientIdentity.cert) {
    throw new TypeError("dedicated authority mTLS client identity is required");
  }
  if (!HASH.test(serverFingerprint ?? "")) {
    throw new TypeError("authority server SPKI fingerprint is required");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      typeof request !== "function") {
    throw new TypeError("authority timeout or request transport is invalid");
  }
  const pins = new Set([serverFingerprint]);

  return Object.freeze({
    async state(input) {
      const stableRequest = validateRequest(input);
      let response;
      try {
        response = await request({
          url: url.origin,
          method: "POST",
          path: "/v1/authority/state",
          body: stableRequest,
          pins,
          identity: clientIdentity,
          timeoutMs,
        });
      } catch (error) {
        const code = error?.code;
        if (["TIMEOUT", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"].includes(code)) {
          fail("WITNESS_UNAVAILABLE");
        }
        if (code === "TLS_PIN_MISMATCH") fail("WITNESS_AUTHORITY_TLS_PIN_MISMATCH");
        if (code === "BAD_JSON" || code === "TOO_LARGE" || code === "INSECURE_PEER") {
          fail("WITNESS_AUTHORITY_TRANSPORT_INVALID");
        }
        fail("WITNESS_AUTHORITY_TRANSPORT_FAILURE");
      }
      if (!response || response.status !== 200 ||
          !response.body || typeof response.body !== "object" || Array.isArray(response.body)) {
        const code = response?.body?.error;
        if (code === "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE" || code === "WITNESS_UNAVAILABLE") fail(code);
        if (code === "WITNESS_AUTHORITY_UNAUTHORIZED") fail(code);
        if (code === "WITNESS_AUTHORITY_STATE_REQUEST_INVALID") fail(code);
        fail("WITNESS_AUTHORITY_STATE_RESPONSE_REJECTED");
      }
      if (Object.keys(response.body).sort().join("|") !== "payload|signature" ||
          !response.body.payload || typeof response.body.payload !== "object" ||
          Array.isArray(response.body.payload) ||
          typeof response.body.signature !== "string" || !/^[0-9a-f]{128}$/.test(response.body.signature)) {
        fail("WITNESS_AUTHORITY_STATE_RESPONSE_INVALID");
      }
      return Object.freeze({
        payload: Object.freeze({ ...response.body.payload }),
        signature: response.body.signature,
      });
    },
  });
}
