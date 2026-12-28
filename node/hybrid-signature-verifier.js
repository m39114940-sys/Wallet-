// Isolated dual-signature verifier for the canonical hybrid envelope.
// Requires Node.js >=24.8.0 for ML-DSA-65 WebCrypto with a non-empty context.
// It verifies signatures against caller-supplied public keys; validator-set authorization
// must be performed by a separate trusted registry before this result is accepted.
// This module is intentionally not imported by consensus or node runtime code.
import { createHash, timingSafeEqual, webcrypto } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  decodeHybridSignatureEnvelope,
  ED25519_SIGNATURE_BYTES,
  MLDSA65_SIGNATURE_BYTES,
} from "./hybrid-signature-envelope.js";

export const supportsNativeMlDsa = (() => {
  const parts = String(process.versions.node || "").split(".").map(Number);
  const major = Number.isFinite(parts[0]) ? parts[0] : 0;
  const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
  return major > 24 || (major === 24 && minor >= 8);
})();

export const ED25519_PUBLIC_KEY_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const HYBRID_MLDSA_CONTEXT = Buffer.from("SNN-CONSENSUS-HYBRID-v1", "ascii");

function isBytes(value, length) {
  return (Buffer.isBuffer(value) || value instanceof Uint8Array) && value.byteLength === length;
}

function fingerprint(value) {
  return createHash("sha256").update(value).digest();
}

function sameBytes(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function verifyHybridSignatureEnvelope(input) {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
        !Object.hasOwn(input, "envelope") ||
        !Object.hasOwn(input, "ed25519PublicKey") ||
        !Object.hasOwn(input, "mldsa65PublicKey") ||
        Reflect.ownKeys(input).length !== 3) return false;

    if (!isBytes(input.ed25519PublicKey, ED25519_PUBLIC_KEY_BYTES) ||
        !isBytes(input.mldsa65PublicKey, MLDSA65_PUBLIC_KEY_BYTES)) return false;

    const decoded = decodeHybridSignatureEnvelope(input.envelope);
    const edPublicBytes = Buffer.from(input.ed25519PublicKey);
    const mlPublicBytes = Buffer.from(input.mldsa65PublicKey);
    const edKeyId = Buffer.from(decoded.ed25519KeyId, "hex");
    const mlKeyId = Buffer.from(decoded.mldsa65KeyId, "hex");

    // Bind the envelope's key identifiers to the exact public keys supplied by
    // the caller. Authorization of those keys for a validator is external.
    if (!sameBytes(fingerprint(edPublicBytes), edKeyId) ||
        !sameBytes(fingerprint(mlPublicBytes), mlKeyId)) return false;

    const subtle = webcrypto.subtle;
    const [edKey, mlKey] = await Promise.all([
      subtle.importKey("raw", edPublicBytes, { name: "Ed25519" }, false, ["verify"]),
      subtle.importKey("raw-public", mlPublicBytes, { name: "ML-DSA-65" }, false, ["verify"]),
    ]);

    const [edValid, mlValid] = await Promise.all([
      subtle.verify("Ed25519", edKey, decoded.ed25519Signature, decoded.payload),
      subtle.verify(
        { name: "ML-DSA-65", context: HYBRID_MLDSA_CONTEXT },
        mlKey,
        decoded.mldsa65Signature,
        decoded.payload,
      ),
    ]);
    return edValid === true && mlValid === true;
  } catch {
    // Unsupported algorithm, malformed key, parser error, or verifier error
    // is a hard rejection; never downgrade to single-signature acceptance.
    return false;
  }
}
