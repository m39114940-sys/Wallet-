// Shared inbound P2P admission gate for HTTP routes.
// It reuses the Hashcash verifier and the durable replay ledger. Callers must
// invoke it before parsing a protected body, queueing the route handler or
// writing any storage.

import { ChainError } from "../chain/core.js";
import { authorizeP2PAdmission } from "./p2p-admission-gate.js";
import { matchesAdmissionPayloadDigest } from "./p2p-admission-payload.js";
import { admissionPurposeForPath } from "./p2p-network-paths.js";

export const ADMISSION_CHALLENGE_HEADER = "x-snn-admission-challenge";
export const ADMISSION_SOLUTION_HEADER = "x-snn-admission-solution";

function fail(code, message) {
  throw new ChainError(code, message ?? code);
}

export function admissionPayloadBytesForRequest({ method, url, rawBody }) {
  if (method === "GET" || method === "HEAD") {
    if (typeof url !== "string" || url.length === 0 || url.length > 8_192) {
      fail("ADMISSION_PAYLOAD_BYTES_INVALID", "طلب Admission بلا جسم أو عنوان صالح.");
    }
    return Buffer.from(url, "utf8");
  }
  if (!(rawBody instanceof Buffer)) {
    fail("ADMISSION_PAYLOAD_BYTES_INVALID", "بايتات طلب Admission غير متاحة.");
  }
  return rawBody;
}

export function hasAdmissionProofHeaders(headers) {
  if (!headers || typeof headers !== "object") return false;
  const challenge = headers[ADMISSION_CHALLENGE_HEADER];
  const solution = headers[ADMISSION_SOLUTION_HEADER];
  return typeof challenge === "string" && challenge.length > 0 &&
    typeof solution === "string" && solution.length > 0;
}

/**
 * Verify a scoped Hashcash proof and durably consume its challenge nonce.
 * Returns null for a path that does not require admission. Throws a ChainError
 * with a stable ADMISSION_* code on any missing, invalid or replayed proof.
 */
export function requireInboundAdmission({ node, method, url, pathname, rawBody, headers }) {
  const purpose = admissionPurposeForPath(pathname, method);
  if (purpose === null) return null;
  if (!node.admissionSecret || !node.admissionReplayLedger) {
    fail("ADMISSION_UNAVAILABLE", "مدقق Admission غير متاح.");
  }

  const encodedChallenge = headers?.[ADMISSION_CHALLENGE_HEADER];
  const solutionNonce = headers?.[ADMISSION_SOLUTION_HEADER];
  if (typeof encodedChallenge !== "string" || encodedChallenge.length > 2_048 ||
      typeof solutionNonce !== "string" || !/^[0-9a-f]{32}$/.test(solutionNonce)) {
    fail("ADMISSION_PROOF_REQUIRED", "إثبات Admission مطلوب.");
  }

  let admissionChallenge;
  try {
    const decoded = Buffer.from(encodedChallenge, "base64url");
    if (decoded.toString("base64url") !== encodedChallenge) throw new Error("non-canonical");
    admissionChallenge = JSON.parse(decoded.toString("utf8"));
  } catch {
    fail("ADMISSION_CHALLENGE_INVALID", "تحدي Admission غير صالح.");
  }
  if (typeof admissionChallenge?.payloadDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(admissionChallenge.payloadDigest)) {
    fail("ADMISSION_CHALLENGE_INVALID", "بصمة تحدي Admission غير صالحة.");
  }

  const payloadBytes = admissionPayloadBytesForRequest({ method, url, rawBody });
  const payloadDigest = matchesAdmissionPayloadDigest(payloadBytes, admissionChallenge.payloadDigest)
    ? admissionChallenge.payloadDigest : null;
  if (payloadDigest === null) {
    fail("ADMISSION_PAYLOAD_MISMATCH", "بايتات الطلب لا تطابق التحدي.");
  }

  try {
    return authorizeP2PAdmission({
      secret: node.admissionSecret,
      challenge: admissionChallenge,
      solutionNonce,
      expectedChainId: node.genesis.chainId,
      expectedPurpose: purpose,
      expectedPayloadDigest: payloadDigest,
      ledger: node.admissionReplayLedger,
    });
  } catch (error) {
    if (error instanceof ChainError) throw error;
    const code = typeof error?.code === "string" && error.code.startsWith("ADMISSION_")
      ? error.code : "ADMISSION_INVALID";
    const message = code === "ADMISSION_REPLAY_DETECTED"
      ? "إثبات Admission سبق استخدامه."
      : (error?.message ?? "إثبات Admission غير صالح.");
    fail(code, message);
  }
}
