// ML-KEM-768 (FIPS 203) — thin, auditable wrapper over the vendored @noble/post-quantum
// implementation. Pure JavaScript over @noble/hashes; no new runtime dependencies.
// Vendored files: ./ml-kem.js, ./_crystals.js, ./_hashes.js, ./utils.js (MIT).

import { ml_kem768 } from "./ml-kem.js";

export const ML_KEM_768 = Object.freeze({
  algorithm: "ml-kem-768",
  standard: "FIPS 203",
  parameterSet: "ML-KEM-768",
  publicKeyBytes: 1184,
  secretKeyBytes: 2400,
  cipherTextBytes: 1088,
  sharedSecretBytes: 32,
  seedBytes: 64,
  messageBytes: 32,
});

const PK = ML_KEM_768.publicKeyBytes;
const SK = ML_KEM_768.secretKeyBytes;
const CT = ML_KEM_768.cipherTextBytes;
const SS = ML_KEM_768.sharedSecretBytes;
const SEED = ML_KEM_768.seedBytes;
const MSG = ML_KEM_768.messageBytes;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function toUint8(value, name) {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  fail("MLKEM_INVALID_INPUT");
}

export function keygen(seed) {
  let s = seed;
  if (s === undefined) {
    s = undefined;
  } else {
    const arr = toUint8(s);
    if (arr.byteLength !== SEED) fail("MLKEM_INVALID_SEED_LENGTH");
    s = arr;
  }
  const result = ml_kem768.keygen(s);
  return {
    publicKey: Uint8Array.from(result.publicKey),
    secretKey: Uint8Array.from(result.secretKey),
  };
}

export function encaps(publicKey, message) {
  const pk = toUint8(publicKey);
  if (pk.byteLength !== PK) fail("MLKEM_INVALID_PUBLIC_KEY_LENGTH");
  let msg = message;
  if (msg !== undefined) {
    const arr = toUint8(msg);
    if (arr.byteLength !== MSG) fail("MLKEM_INVALID_MESSAGE_LENGTH");
    msg = arr;
  }
  const result = ml_kem768.encapsulate(pk, msg);
  return {
    cipherText: Uint8Array.from(result.cipherText),
    sharedSecret: Uint8Array.from(result.sharedSecret),
  };
}

export const encapsulate = encaps;

export function decaps(cipherText, secretKey) {
  const ct = toUint8(cipherText);
  if (ct.byteLength !== CT) fail("MLKEM_INVALID_CIPHERTEXT_LENGTH");
  const sk = toUint8(secretKey);
  if (sk.byteLength !== SK) fail("MLKEM_INVALID_SECRET_KEY_LENGTH");
  const result = ml_kem768.decapsulate(ct, sk);
  return Uint8Array.from(result);
}

export const decapsulate = decaps;

// Convenience: derive public key from secret key.
export function getPublicKey(secretKey) {
  const sk = toUint8(secretKey);
  if (sk.byteLength !== SK) fail("MLKEM_INVALID_SECRET_KEY_LENGTH");
  return Uint8Array.from(ml_kem768.getPublicKey(sk));
}
