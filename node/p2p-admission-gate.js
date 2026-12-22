import { verifyAdmissionProof } from "./p2p-admission-hashcash.js";
import { DurableAdmissionReplayLedger } from "./durable-admission-replay-ledger.js";

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function ownDataRecord(value, keys, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) fail("ADMISSION_GATE_INPUT_INVALID");
  const own = Reflect.ownKeys(value);
  const allowed = new Set([...keys, ...optional]);
  if (keys.some((key) => !own.includes(key)) ||
      own.length < keys.length || own.length > allowed.size ||
      own.some((key) => typeof key !== "string" || !allowed.has(key))) {
    fail("ADMISSION_GATE_INPUT_INVALID");
  }
  const copy = Object.create(null);
  for (const key of own) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
      fail("ADMISSION_GATE_INPUT_INVALID");
    }
    copy[key] = descriptor.value;
  }
  return copy;
}

/**
 * Verify scoped Hashcash and durably consume its challenge nonce.
 * The caller must invoke this before any expensive protected operation.
 * A ledger failure is propagated and must reject the request (fail closed).
 */
export function authorizeP2PAdmission(untrustedInput) {
  const input = ownDataRecord(untrustedInput, [
    "secret", "challenge", "solutionNonce", "expectedChainId",
    "expectedPurpose", "expectedPayloadDigest", "ledger",
  ], ["nowMs"]);
  if (!(input.ledger instanceof DurableAdmissionReplayLedger)) {
    fail("ADMISSION_GATE_DURABLE_LEDGER_REQUIRED");
  }
  const challenge = ownDataRecord(input.challenge, [
    "chainId", "purpose", "issuedAt", "expiresAt", "difficultyBits",
    "challengeNonce", "payloadDigest", "mac",
  ]);
  const verified = verifyAdmissionProof({
    secret: input.secret,
    challenge: { ...challenge },
    solutionNonce: input.solutionNonce,
    expectedChainId: input.expectedChainId,
    expectedPurpose: input.expectedPurpose,
    expectedPayloadDigest: input.expectedPayloadDigest,
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
  });
  const consumed = ownDataRecord(input.ledger.consume({
    challengeNonce: challenge.challengeNonce,
    expiresAt: challenge.expiresAt,
    proofDigest: verified.digest,
  }), ["accepted", "sequence", "recordHash"]);
  if (consumed.accepted !== true ||
      !Number.isSafeInteger(consumed.sequence) || consumed.sequence < 1 ||
      typeof consumed.recordHash !== "string" || !/^[0-9a-f]{64}$/.test(consumed.recordHash)) {
    fail("ADMISSION_GATE_LEDGER_INVALID");
  }
  return Object.freeze({
    accepted: true,
    digest: verified.digest,
    difficultyBits: verified.difficultyBits,
    replaySequence: consumed.sequence,
    replayRecordHash: consumed.recordHash,
  });
}
