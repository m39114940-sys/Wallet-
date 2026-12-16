// Isolated hybrid proof of possession (Ed25519 + ML-DSA-65), v1.
// Specification: docs/security/hybrid-proof-of-possession-v1.md.
// Key identifiers use node/hybrid-key-id.js (framing v1).
// Not imported by consensus, node, wallet, or network runtime code.
import { Buffer } from "node:buffer";
import { timingSafeEqual, webcrypto } from "node:crypto";
import { computeHybridKeyId } from "./hybrid-key-id.js";

const subtle = webcrypto.subtle;

export const POP_DOMAIN = "SNN-HYBRID-POP-v1";
// ML-DSA context for proofs. Distinct from the consensus context, so a vote signature never proves possession.
export const POP_MLDSA_CONTEXT = Buffer.from(POP_DOMAIN, "ascii");
export const POP_NONCE_BYTES = 32;
const ED25519_PUBLIC_BYTES = 32;
const MLDSA65_PUBLIC_BYTES = 1952;
const ED25519_SIGNATURE_BYTES = 64;
const MLDSA65_SIGNATURE_BYTES = 3309;
const MAX_ID_BYTES = 128;
const NO_RETIREMENT = Buffer.alloc(8, 0xff);
const CHALLENGE_KEYS = Object.freeze([
  "chainId",
  "validatorId",
  "keyEpoch",
  "activationHeight",
  "retirementHeight",
  "ed25519KeyId",
  "mldsa65KeyId",
  "registrationNonce",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((key) => typeof key !== "string")) return false;
  const allowed = new Set(expected);
  return keys.every((key) => allowed.has(key));
}

function u64(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("HYBRID_POP_FIELD_INVALID");
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function lengthPrefixed(text) {
  if (typeof text !== "string" || text.length === 0) fail("HYBRID_POP_FIELD_INVALID");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > MAX_ID_BYTES) fail("HYBRID_POP_FIELD_INVALID");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([length, bytes]);
}

function keyIdBytes(hex) {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) fail("HYBRID_POP_FIELD_INVALID");
  return Buffer.from(hex, "hex");
}

function nonceBytes(value) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array) || value.byteLength !== POP_NONCE_BYTES) {
    fail("HYBRID_POP_FIELD_INVALID");
  }
  return Buffer.from(value);
}

// Builds the canonical challenge bytes that both keys sign.
export function buildPopChallenge(params) {
  if (!exactKeys(params, CHALLENGE_KEYS)) fail("HYBRID_POP_PARAMS_INVALID");
  const retirement = params.retirementHeight === null
    ? NO_RETIREMENT
    : u64(params.retirementHeight);
  if (params.retirementHeight !== null && params.retirementHeight <= params.activationHeight) {
    fail("HYBRID_POP_FIELD_INVALID");
  }
  return Buffer.concat([
    Buffer.from(POP_DOMAIN, "ascii"),
    lengthPrefixed(params.chainId),
    lengthPrefixed(params.validatorId),
    u64(params.keyEpoch),
    u64(params.activationHeight),
    retirement,
    keyIdBytes(params.ed25519KeyId),
    keyIdBytes(params.mldsa65KeyId),
    nonceBytes(params.registrationNonce),
  ]);
}

// Produces both signatures over the same challenge. Both keys are required.
export async function signPopChallenge(params, keys) {
  if (keys === null || typeof keys !== "object" ||
      !keys.ed25519PrivateKey || !keys.mldsa65PrivateKey) fail("HYBRID_POP_KEYS_INVALID");
  const challenge = buildPopChallenge(params);
  const [ed25519Signature, mldsa65Signature] = await Promise.all([
    subtle.sign("Ed25519", keys.ed25519PrivateKey, challenge),
    subtle.sign({ name: "ML-DSA-65", context: POP_MLDSA_CONTEXT }, keys.mldsa65PrivateKey, challenge),
  ]);
  return {
    ed25519Signature: Buffer.from(ed25519Signature),
    mldsa65Signature: Buffer.from(mldsa65Signature),
  };
}

// Returns true only if both signatures verify over the challenge rebuilt from the registry record.
// The nonce must equal the chain's current nonce, and both key identifiers must be recomputed.
export async function verifyPopProof({ params, expectedNonce, ed25519PublicKey, mldsa65PublicKey, proof }) {
  try {
    if (!exactKeys(proof, ["ed25519Signature", "mldsa65Signature"])) return false;
    const expected = nonceBytes(expectedNonce);
    const nonce = nonceBytes(params.registrationNonce);
    if (!timingSafeEqual(expected, nonce)) return false;

    if (!(Buffer.isBuffer(ed25519PublicKey) || ed25519PublicKey instanceof Uint8Array) ||
        ed25519PublicKey.byteLength !== ED25519_PUBLIC_BYTES ||
        !(Buffer.isBuffer(mldsa65PublicKey) || mldsa65PublicKey instanceof Uint8Array) ||
        mldsa65PublicKey.byteLength !== MLDSA65_PUBLIC_BYTES) return false;
    if (!(Buffer.isBuffer(proof.ed25519Signature) || proof.ed25519Signature instanceof Uint8Array) ||
        proof.ed25519Signature.byteLength !== ED25519_SIGNATURE_BYTES ||
        !(Buffer.isBuffer(proof.mldsa65Signature) || proof.mldsa65Signature instanceof Uint8Array) ||
        proof.mldsa65Signature.byteLength !== MLDSA65_SIGNATURE_BYTES) return false;

    // Never trust an identifier supplied with the record; recompute it from the key bytes.
    if (computeHybridKeyId("ed25519", ed25519PublicKey) !== params.ed25519KeyId ||
        computeHybridKeyId("mldsa65", mldsa65PublicKey) !== params.mldsa65KeyId) return false;

    const challenge = buildPopChallenge(params);
    const [edKey, mlKey] = await Promise.all([
      subtle.importKey("raw", Buffer.from(ed25519PublicKey), { name: "Ed25519" }, false, ["verify"]),
      subtle.importKey("raw-public", Buffer.from(mldsa65PublicKey), { name: "ML-DSA-65" }, false, ["verify"]),
    ]);
    const [edValid, mlValid] = await Promise.all([
      subtle.verify("Ed25519", edKey, proof.ed25519Signature, challenge),
      subtle.verify({ name: "ML-DSA-65", context: POP_MLDSA_CONTEXT }, mlKey, proof.mldsa65Signature, challenge),
    ]);
    return edValid === true && mlValid === true;
  } catch {
    // Any malformed input, unsupported algorithm, or verifier error is a rejection.
    return false;
  }
}
