// Isolated dual-signature verifier for the canonical hybrid envelope.
// Requires Node.js >=24.8.0 for ML-DSA-65 WebCrypto with a non-empty context.
// It verifies signatures against caller-supplied public keys; validator-set authorization
// must be performed by a separate trusted registry before this result is accepted.
// This module is intentionally not imported by consensus or node runtime code.
import { webcrypto } from "node:crypto";
import { Buffer } from "node:buffer";
import { computeHybridKeyId } from "./hybrid-key-id.js";
import {
  decodeHybridSignatureEnvelope,
  ED25519_SIGNATURE_BYTES,
  MLDSA65_SIGNATURE_BYTES,
} from "./hybrid-signature-envelope.js";

export const ED25519_PUBLIC_KEY_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const HYBRID_MLDSA_CONTEXT = Buffer.from("SNN-CONSENSUS-HYBRID-v1", "ascii");

function isBytes(value, length) {
  return (Buffer.isBuffer(value) || value instanceof Uint8Array) && value.byteLength === length;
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

    // Bind the envelope's key identifiers to the exact public keys supplied by the
    // caller, using framing v1 (docs/security/hybrid-key-id-framing-v1.md).
    // Authorization of those keys for a validator is external.
    if (computeHybridKeyId("ed25519", edPublicBytes) !== decoded.ed25519KeyId ||
        computeHybridKeyId("mldsa65", mlPublicBytes) !== decoded.mldsa65KeyId) return false;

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
