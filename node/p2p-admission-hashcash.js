import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const DOMAIN = "SNN-P2P-ADMISSION-HASHCASH-V1";
const MAX_DIFFICULTY_BITS = 28;
const MAX_TTL_MS = 5 * 60 * 1000;
const HEX32 = /^[0-9a-f]{64}$/;
const HEX16 = /^[0-9a-f]{32}$/;

function reject(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function snapshot(value, keys, optional = [], code) {
  if (typeof optional === "string") { code = optional; optional = []; }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) reject(code);
  const own = Reflect.ownKeys(value);
  const required = [...keys].sort();
  const allowed = new Set([...keys, ...optional]);
  if (own.some((key) => typeof key !== "string" || !allowed.has(key)) ||
      keys.some((key) => !own.includes(key))) reject(code);
  const actual = own.sort();
  const copy = Object.create(null);
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) reject(code);
    copy[key] = descriptor.value;
  }
  return copy;
}

function validateScope({ chainId, purpose, payloadDigest }) {
  if (typeof chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(chainId) ||
      typeof purpose !== "string" || !/^[a-z0-9-]{1,48}$/.test(purpose) ||
      typeof payloadDigest !== "string" || !HEX32.test(payloadDigest)) {
    reject("ADMISSION_SCOPE_INVALID");
  }
}

function challengeBody(challenge) {
  return [
    DOMAIN,
    challenge.chainId,
    challenge.purpose,
    String(challenge.issuedAt),
    String(challenge.expiresAt),
    String(challenge.difficultyBits),
    challenge.challengeNonce,
    challenge.payloadDigest,
  ].join("|");
}

function macFor(secret, challenge) {
  return createHmac("sha256", secret).update(challengeBody(challenge), "utf8").digest("hex");
}

function hasLeadingZeroBits(hexDigest, bits) {
  const bytes = Buffer.from(hexDigest, "hex");
  const wholeBytes = Math.floor(bits / 8);
  const remainingBits = bits % 8;
  for (let i = 0; i < wholeBytes; i++) if (bytes[i] !== 0) return false;
  if (remainingBits === 0) return true;
  return (bytes[wholeBytes] >>> (8 - remainingBits)) === 0;
}

export function createAdmissionChallenge(untrustedInput) {
  const input = snapshot(untrustedInput,
    ["secret", "chainId", "purpose", "payloadDigest"],
    ["difficultyBits", "nowMs", "ttlMs"], "ADMISSION_CONFIG_INVALID");
  const {
    secret, chainId, purpose, payloadDigest,
    difficultyBits = 12, nowMs = Date.now(), ttlMs = 60_000,
  } = input;
  validateScope({ chainId, purpose, payloadDigest });
  if (!Buffer.isBuffer(secret) || secret.length < 32 ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS ||
      !Number.isSafeInteger(difficultyBits) || difficultyBits < 1 ||
      difficultyBits > MAX_DIFFICULTY_BITS) reject("ADMISSION_CONFIG_INVALID");
  const challenge = {
    chainId,
    purpose,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    difficultyBits,
    challengeNonce: randomBytes(16).toString("hex"),
    payloadDigest,
  };
  return Object.freeze({ ...challenge, mac: macFor(secret, challenge) });
}

export function admissionWorkDigest(challenge, solutionNonce) {
  const snapshotChallenge = snapshot(challenge, [
    "chainId", "purpose", "issuedAt", "expiresAt", "difficultyBits",
    "challengeNonce", "payloadDigest", "mac",
  ], "ADMISSION_CHALLENGE_INVALID");
  if (typeof solutionNonce !== "string" || !HEX16.test(solutionNonce)) {
    reject("ADMISSION_SOLUTION_INVALID");
  }
  const { mac, ...body } = snapshotChallenge;
  validateScope(body);
  return createHash("sha256")
    .update(DOMAIN, "utf8").update("|", "utf8")
    .update(challengeBody(body), "utf8").update("|", "utf8")
    .update(solutionNonce, "hex").digest("hex");
}

export function verifyAdmissionProof(untrustedInput) {
  const input = snapshot(untrustedInput, [
    "secret", "challenge", "solutionNonce", "expectedChainId",
    "expectedPurpose", "expectedPayloadDigest",
  ], ["nowMs"], "ADMISSION_INPUT_INVALID");
  const { challenge: untrusted, ...expectedInput } = input;
  const expected = { ...expectedInput, nowMs: expectedInput.nowMs ?? Date.now() };
  const challenge = snapshot(untrusted, [
    "chainId", "purpose", "issuedAt", "expiresAt", "difficultyBits",
    "challengeNonce", "payloadDigest", "mac",
  ], "ADMISSION_CHALLENGE_INVALID");
  const { mac, ...body } = challenge;
  validateScope(body);
  if (!Buffer.isBuffer(expected.secret) || expected.secret.length < 32 ||
      !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 0 ||
      !Number.isSafeInteger(body.issuedAt) || !Number.isSafeInteger(body.expiresAt) ||
      body.issuedAt > expected.nowMs || body.expiresAt <= expected.nowMs ||
      body.expiresAt <= body.issuedAt || body.expiresAt - body.issuedAt > MAX_TTL_MS ||
      !Number.isSafeInteger(body.difficultyBits) || body.difficultyBits < 1 ||
      body.difficultyBits > MAX_DIFFICULTY_BITS ||
      typeof body.challengeNonce !== "string" || !HEX16.test(body.challengeNonce) ||
      typeof mac !== "string" || !HEX32.test(mac)) reject("ADMISSION_CHALLENGE_INVALID");
  if (body.chainId !== expected.expectedChainId ||
      body.purpose !== expected.expectedPurpose ||
      body.payloadDigest !== expected.expectedPayloadDigest) reject("ADMISSION_SCOPE_MISMATCH");
  const expectedMac = Buffer.from(macFor(expected.secret, body), "hex");
  const suppliedMac = Buffer.from(mac, "hex");
  if (!timingSafeEqual(expectedMac, suppliedMac)) reject("ADMISSION_MAC_INVALID");
  // Convert the validated null-prototype snapshot to a fresh plain own-data record.
  const digest = admissionWorkDigest({ ...challenge }, expected.solutionNonce);
  if (!hasLeadingZeroBits(digest, body.difficultyBits)) reject("ADMISSION_WORK_INSUFFICIENT");
  return Object.freeze({ valid: true, digest, difficultyBits: body.difficultyBits });
}
