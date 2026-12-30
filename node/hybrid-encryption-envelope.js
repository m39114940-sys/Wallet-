// Hybrid encryption envelope: X25519 + ML-KEM-768 -> HKDF-SHA256 -> AES-256-GCM.
// Canonical, versioned, no silent downgrade.

import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "node:crypto";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { ML_KEM_768, encaps, decaps } from "../chain/pqc/mlkem768.js";
import { assertAlgorithmAllowed } from "../chain/pqc/policy.js";

export const HYBRID_ENVELOPE_VERSION = 1;
export const HYBRID_KEX_ALGORITHM = "x25519";
export const HYBRID_KEM_ALGORITHM = "ml-kem-768";
export const HYBRID_KDF_ALGORITHM = "hkdf-sha256";
export const HYBRID_AEAD_ALGORITHM = "aes-256-gcm";
export const HYBRID_ALGORITHM_SUITE = `${HYBRID_KEX_ALGORITHM}+${HYBRID_KEM_ALGORITHM}/${HYBRID_KDF_ALGORITHM}/${HYBRID_AEAD_ALGORITHM}`;
export const X25519_PUBLIC_KEY_BYTES = 32;
export const X25519_SECRET_KEY_BYTES = 32;
export const MLKEM768_CIPHERTEXT_BYTES = ML_KEM_768.cipherTextBytes;
export const AES_NONCE_BYTES = 12;
export const AES_TAG_BYTES = 16;

const ENVELOPE_KEYS = ["v", "x25519_pk", "mlkem_ct", "nonce", "ciphertext", "tag"];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((k) => typeof k !== "string")) return false;
  const allowed = new Set(expected);
  return keys.every((k) => allowed.has(k));
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      return Uint8Array.from(keys.sort((a, b) => Number(a) - Number(b)).map((k) => value[k]));
    }
  }
  fail("ENVELOPE_INVALID_BYTES");
}

function fieldToBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  if (typeof value === "string") {
    try {
      const decoded = Buffer.from(value, "base64");
      if (decoded.length > 0) return new Uint8Array(decoded);
    } catch {}
    return new TextEncoder().encode(value);
  }
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      return Uint8Array.from(keys.sort((a, b) => Number(a) - Number(b)).map((k) => value[k]));
    }
  }
  fail("ENVELOPE_INVALID_BYTES");
}

function chainIdFromAad(aad) {
  if (aad && typeof aad === "object" && !Array.isArray(aad) && aad.chainId != null) {
    return String(aad.chainId);
  }
  if (aad && typeof aad === "object" && !Array.isArray(aad) && aad.chain_id != null) {
    return String(aad.chain_id);
  }
  return "";
}

function userAadBytes(aad) {
  if (aad == null) return new Uint8Array(0);
  if (typeof aad === "string") return new TextEncoder().encode(aad);
  if (aad instanceof Uint8Array || Buffer.isBuffer(aad)) return new Uint8Array(aad);
  if (typeof aad === "object") return new TextEncoder().encode(JSON.stringify(aad));
  return new Uint8Array(0);
}

function canonicalInfo(chainId) {
  return new TextEncoder().encode(
    `snn-hybrid-envelope-v${HYBRID_ENVELOPE_VERSION};x25519;ml-kem-768;aes-256-gcm;hkdf-sha256;chainId=${chainId ?? ""}`,
  );
}

function fullAad(chainId, aad) {
  const base = canonicalInfo(chainId);
  const u = userAadBytes(aad);
  const out = new Uint8Array(base.length + 1 + u.length);
  out.set(base, 0);
  out[base.length] = 0x1f;
  out.set(u, base.length + 1);
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function normalizeRecipientKeys(input) {
  if (!input || typeof input !== "object") fail("ENVELOPE_RECIPIENT_KEYS_INVALID");
  let xpk = input.x25519PublicKey ?? input.x25519PublicKeyBytes;
  if (!xpk && input.x25519 && typeof input.x25519 === "object") {
    xpk = input.x25519.publicKey ?? input.x25519.publicKeyBytes;
  }
  let mkp = input.mlkemPublicKey ?? input.mlkemPublicKeyBytes;
  if (!mkp && input.mlkem && typeof input.mlkem === "object") {
    mkp = input.mlkem.publicKey ?? input.mlkem.publicKeyBytes;
  }
  if (!xpk || !mkp) fail("ENVELOPE_RECIPIENT_KEYS_INVALID");
  const x = fieldToBytes(xpk);
  const m = fieldToBytes(mkp);
  if (x.length !== X25519_PUBLIC_KEY_BYTES) fail("ENVELOPE_X25519_PK_LENGTH");
  if (m.length !== ML_KEM_768.publicKeyBytes) fail("ENVELOPE_MLKEM_PK_LENGTH");
  return { x25519PublicKey: x, mlkemPublicKey: m };
}

function normalizeRecipientSecret(input) {
  if (!input || typeof input !== "object") fail("ENVELOPE_RECIPIENT_SECRET_INVALID");
  let xsk = input.x25519SecretKey ?? input.x25519PrivateKey ?? input.x25519SecretKeyBytes;
  if (!xsk && input.x25519 && typeof input.x25519 === "object") {
    xsk = input.x25519.secretKey ?? input.x25519.privateKey;
  }
  let msk = input.mlkemSecretKey ?? input.mlkemSecretKeyBytes;
  if (!msk && input.mlkem && typeof input.mlkem === "object") {
    msk = input.mlkem.secretKey ?? input.mlkem.privateKey;
  }
  if (!xsk || !msk) fail("ENVELOPE_RECIPIENT_SECRET_INVALID");
  const x = fieldToBytes(xsk);
  const m = fieldToBytes(msk);
  if (x.length !== X25519_SECRET_KEY_BYTES) fail("ENVELOPE_X25519_SK_LENGTH");
  if (m.length !== ML_KEM_768.secretKeyBytes) fail("ENVELOPE_MLKEM_SK_LENGTH");
  return { x25519SecretKey: x, mlkemSecretKey: m };
}

function normalizeEnvelope(input) {
  let obj = input;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(Buffer.from(obj, "base64").toString("utf8"));
    } catch {
      fail("ENVELOPE_DOWNGRADE");
    }
  }
  if (obj instanceof Uint8Array || Buffer.isBuffer(obj)) {
    try {
      obj = JSON.parse(Buffer.from(obj).toString("utf8"));
    } catch {
      fail("ENVELOPE_DOWNGRADE");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) fail("ENVELOPE_DOWNGRADE");
  if (!exactKeys(obj, ENVELOPE_KEYS)) fail("ENVELOPE_DOWNGRADE");
  if (obj.v !== HYBRID_ENVELOPE_VERSION) fail("ENVELOPE_DOWNGRADE");
  const xpk = fieldToBytes(obj.x25519_pk);
  const mct = fieldToBytes(obj.mlkem_ct);
  const nonce = fieldToBytes(obj.nonce);
  const ct = fieldToBytes(obj.ciphertext);
  const tag = fieldToBytes(obj.tag);
  if (xpk.length !== X25519_PUBLIC_KEY_BYTES) fail("ENVELOPE_X25519_PK_LENGTH");
  if (mct.length !== MLKEM768_CIPHERTEXT_BYTES) fail("ENVELOPE_MLKEM_CT_LENGTH");
  if (nonce.length !== AES_NONCE_BYTES) fail("ENVELOPE_NONCE_LENGTH");
  if (tag.length !== AES_TAG_BYTES) fail("ENVELOPE_TAG_LENGTH");
  return { v: obj.v, x25519_pk: xpk, mlkem_ct: mct, nonce, ciphertext: ct, tag };
}

export function seal(recipientKeys, plaintext, aad) {
  assertAlgorithmAllowed("x25519", "kem");
  assertAlgorithmAllowed("ml-kem-768", "kem");
  assertAlgorithmAllowed("hkdf-sha256", "kdf");
  assertAlgorithmAllowed("aes-256-gcm", "encryption");
  const rk = normalizeRecipientKeys(recipientKeys);
  const pt = toBytes(plaintext);
  const chainId = chainIdFromAad(aad);
  const ephPriv = new Uint8Array(randomBytes(X25519_SECRET_KEY_BYTES));
  // ensure valid (x25519 doesn't require clamping for getPublicKey? it does internally)
  const ephPub = x25519.getPublicKey(ephPriv);
  const xss = x25519.getSharedSecret(ephPriv, rk.x25519PublicKey);
  const { cipherText: mlkemCt, sharedSecret: mlkemSs } = encaps(rk.mlkemPublicKey);
  const ikm = concatBytes(xss, mlkemSs);
  const salt = new Uint8Array(32);
  const info = canonicalInfo(chainId);
  const key = hkdf(sha256, ikm, salt, info, 32);
  const nonce = new Uint8Array(randomBytes(AES_NONCE_BYTES));
  const aadB = fullAad(chainId, aad);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(nonce));
  cipher.setAAD(Buffer.from(aadB));
  const ct = Buffer.concat([cipher.update(Buffer.from(pt)), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: HYBRID_ENVELOPE_VERSION,
    x25519_pk: Uint8Array.from(ephPub),
    mlkem_ct: Uint8Array.from(mlkemCt),
    nonce: Uint8Array.from(nonce),
    ciphertext: Uint8Array.from(ct),
    tag: Uint8Array.from(tag),
  };
}

export function open(recipientSecret, envelope, aad) {
  assertAlgorithmAllowed("x25519", "kem");
  assertAlgorithmAllowed("ml-kem-768", "kem");
  assertAlgorithmAllowed("hkdf-sha256", "kdf");
  assertAlgorithmAllowed("aes-256-gcm", "encryption");
  const env = normalizeEnvelope(envelope);
  const rs = normalizeRecipientSecret(recipientSecret);
  const chainId = chainIdFromAad(aad);
  const xss = x25519.getSharedSecret(rs.x25519SecretKey, env.x25519_pk);
  const mlkemSs = decaps(env.mlkem_ct, rs.mlkemSecretKey);
  const ikm = concatBytes(xss, mlkemSs);
  const salt = new Uint8Array(32);
  const info = canonicalInfo(chainId);
  const key = hkdf(sha256, ikm, salt, info, 32);
  const aadB = fullAad(chainId, aad);
  // Pin the GCM tag length: a shorter tag must never be accepted.
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(env.nonce), {
    authTagLength: AES_TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aadB));
  decipher.setAuthTag(Buffer.from(env.tag));
  let pt;
  try {
    pt = Buffer.concat([decipher.update(Buffer.from(env.ciphertext)), decipher.final()]);
  } catch {
    fail("ENVELOPE_DECRYPTION_FAILED");
  }
  return Uint8Array.from(pt);
}

// Base64 helpers for UI/copy.
export function envelopeToBase64(envelope) {
  const env = normalizeEnvelope(envelope);
  const obj = {
    v: env.v,
    x25519_pk: Buffer.from(env.x25519_pk).toString("base64"),
    mlkem_ct: Buffer.from(env.mlkem_ct).toString("base64"),
    nonce: Buffer.from(env.nonce).toString("base64"),
    ciphertext: Buffer.from(env.ciphertext).toString("base64"),
    tag: Buffer.from(env.tag).toString("base64"),
  };
  return Buffer.from(JSON.stringify(obj)).toString("base64");
}

export function envelopeFromBase64(str) {
  return normalizeEnvelope(str);
}
