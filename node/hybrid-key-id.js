// Isolated key identifier computation for hybrid validator keys, framing v1.
// Specification: docs/security/hybrid-key-id-framing-v1.md.
// Not imported by consensus, node, wallet, or network runtime code.
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";

export const KEY_ID_DOMAIN = "SNN-HYBRID-KEY-ID-v1";

// Canonical raw public-key lengths. SPKI or any other wrapping has a different length and is rejected.
export const KEY_ID_SUITES = Object.freeze({
  ed25519: Object.freeze({ tag: 0x01, length: 32 }),
  mldsa65: Object.freeze({ tag: 0x02, length: 1952 }),
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

// Returns the 64-character lowercase hex identifier for a canonical raw public key.
export function computeHybridKeyId(suite, publicKey) {
  if (typeof suite !== "string" || !Object.hasOwn(KEY_ID_SUITES, suite)) {
    fail("HYBRID_KEY_ID_SUITE_UNKNOWN");
  }
  const { tag, length } = KEY_ID_SUITES[suite];
  if (!(Buffer.isBuffer(publicKey) || publicKey instanceof Uint8Array) || publicKey.byteLength !== length) {
    fail("HYBRID_KEY_ID_KEY_LENGTH_INVALID");
  }
  const lengthField = Buffer.alloc(2);
  lengthField.writeUInt16BE(length, 0);
  return createHash("sha256")
    .update(KEY_ID_DOMAIN, "ascii")
    .update(Buffer.from([tag]))
    .update(lengthField)
    .update(Buffer.from(publicKey))
    .digest("hex");
}
