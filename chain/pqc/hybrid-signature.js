// Versioned hybrid signature prototype: Ed25519 + ML-DSA-65.
//
// Disabled by default. Every keygen, signing and hybrid-verification call must opt in with
// { enabled: true } or SNN_HYBRID_SIGNATURES=1. Nothing in consensus, Genesis, wallet or
// node runtime imports this module. Legacy Ed25519 (version 1) verification is never blocked
// by the flag and keeps working exactly as before.
//
// Signature version numbering:
//   1 = legacy single Ed25519 signature (existing networks, unchanged)
//   2 = hybrid Ed25519 + ML-DSA-65 envelope, both signatures required over one message
//
// Verification is AND-only: both halves must be valid over the same domain-separated
// payload. There is no fallback from a failed hybrid check to Ed25519.
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { createMlDsa65Provider } from "./provider.js";
import { createCryptoAbstraction } from "./crypto-abstraction.js";
import { createHash } from "./hash-engine.js";

export const HYBRID_SIGNATURE_VERSION = 2;
export const LEGACY_ED25519_VERSION = 1;
export const HYBRID_SIGNATURE_SUITE = "ed25519+mldsa65";
export const HYBRID_SIGNATURE_FLAG = "SNN_HYBRID_SIGNATURES";
// The switch is off unless an explicit reviewed activation enables it.
export const HYBRID_SIGNATURE_ENABLED = false;

export const ED25519_SEED_BYTES = 32;
export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;
export const MLDSA65_SEED_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SECRET_KEY_BYTES = 4032;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const HYBRID_CONTEXT = Buffer.from("SNN-HYBRID-SIG-v2", "ascii");
const SIGNING_DOMAIN = Buffer.from("SNN-HYBRID-SIG-v2|ed25519+mldsa65|", "ascii");
const MAGIC = Buffer.from("SNHS", "ascii");
const MAX_PAYLOAD_BYTES = 4096;
const SUITE_BYTES = Buffer.from(HYBRID_SIGNATURE_SUITE, "ascii");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

export function isHybridSignatureEnabled(env = process.env) {
  return env !== null && typeof env === "object" && env[HYBRID_SIGNATURE_FLAG] === "1";
}

function requireEnabled(options) {
  const explicit = options?.enabled;
  if (explicit === true) return;
  if (explicit === undefined && isHybridSignatureEnabled()) return;
  fail("HYBRID_SIGNATURE_DISABLED", "hybrid signatures are disabled; enable the feature flag explicitly");
}

function asBytes(value, label, code) {
  if (typeof value === "string") return Uint8Array.from(Buffer.from(value, "utf8"));
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  fail(code, `${label} must be bytes`);
}

function exactBytes(value, length, label, code) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    fail(code, `${label} must be exactly ${length} bytes`);
  }
  return Uint8Array.from(value);
}

function payloadBytes(message) {
  const bytes = asBytes(message, "message", "HYBRID_SIGNATURE_BAD_MESSAGE");
  if (bytes.length === 0 || bytes.length > MAX_PAYLOAD_BYTES) {
    fail("HYBRID_SIGNATURE_BAD_MESSAGE", `message length must be between 1 and ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return bytes;
}

function edPrivateKeyFromSeed(seed) {
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]), format: "der", type: "pkcs8" });
}

function edPublicKeyFromSeed(seed) {
  const spki = createPublicKey(edPrivateKeyFromSeed(seed)).export({ format: "der", type: "spki" });
  return Uint8Array.from(spki.subarray(ED25519_SPKI_PREFIX.length));
}

function keyId(publicKey) {
  return createHash("sha256").update(publicKey).digest();
}

function sameBytes(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

export function validateHybridKeyPair(keyPair) {
  if (keyPair === null || typeof keyPair !== "object" || Array.isArray(keyPair)) {
    fail("HYBRID_SIGNATURE_BAD_KEY", "hybrid key pair must be an object");
  }
  if (keyPair.version !== HYBRID_SIGNATURE_VERSION || keyPair.suite !== HYBRID_SIGNATURE_SUITE) {
    fail("HYBRID_SIGNATURE_BAD_KEY", "hybrid key pair has an unsupported version or suite");
  }
  const edSeed = exactBytes(keyPair.ed25519?.seed, ED25519_SEED_BYTES, "Ed25519 seed", "HYBRID_SIGNATURE_BAD_KEY");
  const edPublic = exactBytes(keyPair.ed25519?.publicKey, ED25519_PUBLIC_KEY_BYTES, "Ed25519 public key", "HYBRID_SIGNATURE_BAD_KEY");
  const mlSecret = exactBytes(keyPair.mldsa65?.secretKey, MLDSA65_SECRET_KEY_BYTES, "ML-DSA-65 secret key", "HYBRID_SIGNATURE_BAD_KEY");
  const mlPublic = exactBytes(keyPair.mldsa65?.publicKey, MLDSA65_PUBLIC_KEY_BYTES, "ML-DSA-65 public key", "HYBRID_SIGNATURE_BAD_KEY");
  if (!sameBytes(edPublicKeyFromSeed(edSeed), edPublic)) {
    fail("HYBRID_SIGNATURE_BAD_KEY", "Ed25519 seed does not match its public key");
  }
  return { edSeed, edPublic, mlSecret, mlPublic };
}

// Generates one Ed25519 seed pair and one ML-DSA-65 key pair from 32-byte seeds.
// Explicit seeds make tests deterministic; omitted seeds come from the platform CSPRNG.
export function generateHybridKeyPair(options = {}) {
  requireEnabled(options);
  const edSeed = options.ed25519Seed === undefined
    ? Uint8Array.from(randomBytes(ED25519_SEED_BYTES))
    : exactBytes(options.ed25519Seed, ED25519_SEED_BYTES, "Ed25519 seed", "HYBRID_SIGNATURE_BAD_SEED");
  const mlSeed = options.mldsaSeed === undefined
    ? Uint8Array.from(randomBytes(MLDSA65_SEED_BYTES))
    : exactBytes(options.mldsaSeed, MLDSA65_SEED_BYTES, "ML-DSA-65 seed", "HYBRID_SIGNATURE_BAD_SEED");
  const provider = createMlDsa65Provider();
  const mlPair = provider.keygen(mlSeed);
  return {
    version: HYBRID_SIGNATURE_VERSION,
    suite: HYBRID_SIGNATURE_SUITE,
    ed25519: {
      seed: Uint8Array.from(edSeed),
      publicKey: edPublicKeyFromSeed(edSeed),
    },
    mldsa65: {
      secretKey: Uint8Array.from(mlPair.secretKey),
      publicKey: Uint8Array.from(mlPair.publicKey),
    },
  };
}

export function encodeHybridSignatureEnvelope(input) {
  const keys = ["payload", "ed25519KeyId", "ed25519Signature", "mldsa65KeyId", "mldsa65Signature"];
  if (input === null || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join() !== [...keys].sort().join()) {
    fail("HYBRID_SIGNATURE_ENVELOPE_INVALID", "hybrid signature envelope fields are invalid");
  }
  const payload = payloadBytes(input.payload);
  const edKeyId = exactBytes(input.ed25519KeyId, 32, "Ed25519 key id", "HYBRID_SIGNATURE_ENVELOPE_INVALID");
  const mlKeyId = exactBytes(input.mldsa65KeyId, 32, "ML-DSA-65 key id", "HYBRID_SIGNATURE_ENVELOPE_INVALID");
  const edSignature = exactBytes(input.ed25519Signature, ED25519_SIGNATURE_BYTES, "Ed25519 signature", "HYBRID_ED25519_SIGNATURE_LENGTH");
  const mlSignature = exactBytes(input.mldsa65Signature, MLDSA65_SIGNATURE_BYTES, "ML-DSA-65 signature", "HYBRID_MLDSA65_SIGNATURE_LENGTH");
  const header = Buffer.alloc(4 + 1 + 1 + 4 + SUITE_BYTES.length);
  MAGIC.copy(header, 0);
  header.writeUInt8(HYBRID_SIGNATURE_VERSION, 4);
  header.writeUInt8(SUITE_BYTES.length, 5);
  header.writeUInt32BE(payload.length, 6);
  SUITE_BYTES.copy(header, 10);
  return Buffer.concat([
    header,
    Buffer.from(payload),
    Buffer.from(edKeyId),
    Buffer.from(edSignature),
    Buffer.from(mlKeyId),
    Buffer.from(mlSignature),
  ]);
}

export function decodeHybridSignatureEnvelope(input) {
  if (!(input instanceof Uint8Array)) fail("HYBRID_SIGNATURE_ENCODING_INVALID", "envelope must be bytes");
  const buffer = Buffer.from(input);
  const fixed = 4 + 1 + 1 + 4 + SUITE_BYTES.length + 32 + ED25519_SIGNATURE_BYTES + 32 + MLDSA65_SIGNATURE_BYTES;
  if (buffer.length < fixed + 1 || buffer.length > fixed + MAX_PAYLOAD_BYTES) {
    fail("HYBRID_SIGNATURE_ENCODING_LENGTH", "envelope length is out of range");
  }
  if (!buffer.subarray(0, 4).equals(MAGIC)) fail("HYBRID_SIGNATURE_MAGIC_INVALID", "envelope magic is invalid");
  if (buffer.readUInt8(4) !== HYBRID_SIGNATURE_VERSION) {
    fail("HYBRID_SIGNATURE_VERSION_UNSUPPORTED", "envelope version is not supported");
  }
  const suiteLength = buffer.readUInt8(5);
  if (suiteLength !== SUITE_BYTES.length) fail("HYBRID_SIGNATURE_SUITE_UNSUPPORTED", "envelope suite is not supported");
  const suite = buffer.subarray(10, 10 + suiteLength);
  if (!suite.equals(SUITE_BYTES)) fail("HYBRID_SIGNATURE_SUITE_UNSUPPORTED", "envelope suite is not supported");
  const payloadLength = buffer.readUInt32BE(6);
  if (payloadLength < 1 || payloadLength > MAX_PAYLOAD_BYTES || buffer.length !== fixed + payloadLength) {
    fail("HYBRID_SIGNATURE_ENCODING_LENGTH", "envelope payload length is invalid");
  }
  let offset = 10 + suiteLength;
  const payload = Uint8Array.from(buffer.subarray(offset, offset + payloadLength));
  offset += payloadLength;
  const ed25519KeyId = Uint8Array.from(buffer.subarray(offset, offset + 32));
  offset += 32;
  const ed25519Signature = Uint8Array.from(buffer.subarray(offset, offset + ED25519_SIGNATURE_BYTES));
  offset += ED25519_SIGNATURE_BYTES;
  const mldsa65KeyId = Uint8Array.from(buffer.subarray(offset, offset + 32));
  offset += 32;
  const mldsa65Signature = Uint8Array.from(buffer.subarray(offset, offset + MLDSA65_SIGNATURE_BYTES));
  return {
    version: HYBRID_SIGNATURE_VERSION,
    suite: HYBRID_SIGNATURE_SUITE,
    payload,
    ed25519KeyId,
    ed25519Signature,
    mldsa65KeyId,
    mldsa65Signature,
  };
}

// Signs one payload with both keys and returns the version-2 envelope.
// Both signatures cover the same domain-separated bytes.
export function signHybrid(keyPair, message, options = {}) {
  requireEnabled(options);
  const { edSeed, edPublic, mlSecret, mlPublic } = validateHybridKeyPair(keyPair);
  const payload = payloadBytes(message);
  const signedMessage = Buffer.concat([SIGNING_DOMAIN, Buffer.from(payload)]);
  const crypto = createCryptoAbstraction();
  const edSignature = crypto.sign("ed25519", edSeed, signedMessage);
  if (edSignature.length !== ED25519_SIGNATURE_BYTES) {
    fail("HYBRID_ED25519_SIGNATURE_LENGTH", "Ed25519 signature has an invalid length");
  }
  const provider = createMlDsa65Provider();
  const signOptions = { context: HYBRID_CONTEXT };
  if (options.randomness !== undefined) {
    signOptions.randomness = exactBytes(options.randomness, 32, "ML-DSA-65 randomness", "HYBRID_SIGNATURE_BAD_RANDOMNESS");
  }
  const mlSignature = crypto.sign("ml-dsa-65", mlSecret, signedMessage, signOptions);
  if (mlSignature.length !== MLDSA65_SIGNATURE_BYTES) {
    fail("HYBRID_MLDSA65_SIGNATURE_LENGTH", "ML-DSA-65 signature has an invalid length");
  }
  return encodeHybridSignatureEnvelope({
    payload,
    ed25519KeyId: keyId(edPublic),
    ed25519Signature: edSignature,
    mldsa65KeyId: keyId(mlPublic),
    mldsa65Signature: mlSignature,
  });
}

export function verifyLegacyEd25519(publicKey, message, signature) {
  try {
    if (!(publicKey instanceof Uint8Array) || publicKey.length !== ED25519_PUBLIC_KEY_BYTES) return false;
    if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_BYTES) return false;
    const messageBytes = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
    const crypto = createCryptoAbstraction();
    return crypto.verify("ed25519", publicKey, messageBytes, signature) === true;
  } catch {
    return false;
  }
}

// Verifies a version-2 hybrid envelope. Any missing half, wrong length, tampered byte,
// wrong key, unsupported version/suite or signature mismatch returns false.
export function verifyHybridSignature(envelope, ed25519PublicKey, mldsa65PublicKey, options = {}) {
  try {
    requireEnabled(options);
    if (!(ed25519PublicKey instanceof Uint8Array) || ed25519PublicKey.length !== ED25519_PUBLIC_KEY_BYTES) return false;
    if (!(mldsa65PublicKey instanceof Uint8Array) || mldsa65PublicKey.length !== MLDSA65_PUBLIC_KEY_BYTES) return false;
    const decoded = decodeHybridSignatureEnvelope(envelope);
    if (!sameBytes(keyId(ed25519PublicKey), decoded.ed25519KeyId)) return false;
    if (!sameBytes(keyId(mldsa65PublicKey), decoded.mldsa65KeyId)) return false;
    const signedMessage = Buffer.concat([SIGNING_DOMAIN, Buffer.from(decoded.payload)]);
    const edValid = verifyLegacyEd25519(ed25519PublicKey, signedMessage, decoded.ed25519Signature);
    if (!edValid) return false;
    const crypto = createCryptoAbstraction();
    const mlValid = crypto.verify("ml-dsa-65", mldsa65PublicKey, signedMessage, decoded.mldsa65Signature, { context: HYBRID_CONTEXT });
    return mlValid === true;
  } catch {
    return false;
  }
}

// Version dispatcher for migration tests and future callers.
// Version 1 stays legacy Ed25519; version 2 is the hybrid envelope. Unknown versions are rejected.
export function verifyVersionedSignature(input, options = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("HYBRID_SIGNATURE_BAD_INPUT", "versioned signature input must be an object");
  }
  if (input.version === LEGACY_ED25519_VERSION) {
    const publicKey = asBytes(input.publicKey, "public key", "HYBRID_SIGNATURE_BAD_INPUT");
    const signature = asBytes(input.signature, "signature", "HYBRID_SIGNATURE_BAD_INPUT");
    return verifyLegacyEd25519(publicKey, input.message, signature);
  }
  if (input.version === HYBRID_SIGNATURE_VERSION) {
    return verifyHybridSignature(input.envelope, input.ed25519PublicKey, input.mldsa65PublicKey, options);
  }
  fail("UNSUPPORTED_SIGNATURE_VERSION", "signature version is not supported");
}
