import { timingSafeEqual } from "node:crypto";
import { createHash } from "../chain/pqc/hash-engine.js";
import { TxReplayGuard } from "./tx-security.js";

export const MAX_ADMISSION_PAYLOAD_BYTES = 1_000_000;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

/**
 * Hash the exact bytes that will cross the HTTP transport.
 * Call this on the final serialized body, never on a parsed/reconstructed object.
 */
export function digestAdmissionPayloadBytes(input, { maxBytes = MAX_ADMISSION_PAYLOAD_BYTES } = {}) {
  if (!(Buffer.isBuffer(input) || input instanceof Uint8Array) ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 0 || input.byteLength > maxBytes) {
    fail("ADMISSION_PAYLOAD_BYTES_INVALID");
  }
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Serialize once and return the exact UTF-8 body text plus its digest.
 * Send bodyText unchanged; do not JSON.stringify the original value again.
 */
export function encodeAdmissionJsonPayload(value, { maxBytes = MAX_ADMISSION_PAYLOAD_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) fail("ADMISSION_PAYLOAD_LIMIT_INVALID");
  let bodyText;
  try {
    bodyText = JSON.stringify(value);
  } catch {
    fail("ADMISSION_JSON_SERIALIZATION_FAILED");
  }
  if (typeof bodyText !== "string") fail("ADMISSION_JSON_SERIALIZATION_FAILED");
  const bytes = Buffer.from(bodyText, "utf8");
  if (bytes.byteLength > maxBytes) fail("ADMISSION_PAYLOAD_TOO_LARGE");
  return Object.freeze({
    bodyText,
    payloadDigest: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
  });
}

/** Verify an incoming raw request body before JSON parsing or expensive handling. */
export function matchesAdmissionPayloadDigest(rawBody, expectedDigest) {
  if (typeof expectedDigest !== "string" || !/^[0-9a-f]{64}$/.test(expectedDigest)) {
    fail("ADMISSION_PAYLOAD_DIGEST_INVALID");
  }
  const actual = digestAdmissionPayloadBytes(rawBody);
  const expected = Buffer.from(expectedDigest, "hex");
  const supplied = Buffer.from(actual, "hex");
  // Digests are public request metadata; constant-time comparison is still cheap and avoids
  // accidentally introducing a timing-sensitive comparison if this helper is reused.
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}
