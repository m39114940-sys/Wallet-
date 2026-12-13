// mTLS-authorized HTTPS handler for challenge-bound Witness authority state statements.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function identityKey(request) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      !ID.test(request.chainId ?? "") ||
      !HASH.test(request.validatorPublicKey ?? "") ||
      !ID.test(request.signerInstanceId ?? "")) {
    fail("WITNESS_AUTHORITY_STATE_REQUEST_INVALID");
  }
  return createHash("sha256").update(JSON.stringify([
    request.chainId, request.validatorPublicKey, request.signerInstanceId,
  ])).digest("hex");
}

export function createWitnessAuthorityStateService({ issuer, clients }) {
  if (!issuer || typeof issuer.issue !== "function" ||
      !clients || typeof clients !== "object" || Array.isArray(clients)) {
    throw new TypeError("authority state issuer and explicit mTLS client authorization map are required");
  }
  const entries = Object.entries(clients);
  if (entries.length === 0 || entries.some(([fingerprint, identities]) =>
    !HASH.test(fingerprint) || !Array.isArray(identities) || identities.length === 0 ||
    identities.some((key) => !HASH.test(key)))) {
    throw new TypeError("client map must bind SHA-256 TLS fingerprints to identity keys");
  }
  const authorized = new Map(entries.map(([fingerprint, identities]) =>
    [fingerprint, new Set(identities)]));

  return Object.freeze({
    async authorityState({ clientFingerprint, request }) {
      if (!HASH.test(clientFingerprint ?? "")) fail("WITNESS_AUTHORITY_UNAUTHORIZED");
      const key = identityKey(request);
      if (!authorized.get(clientFingerprint)?.has(key)) {
        fail("WITNESS_AUTHORITY_UNAUTHORIZED");
      }
      return issuer.issue(request);
    },
  });
}
