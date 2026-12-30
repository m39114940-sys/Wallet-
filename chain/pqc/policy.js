// Unified, fail-closed crypto policy for SNN.
//
// One registry of allowed algorithms. Every signing/encryption/KDF/KEM path is
// expected to ask this module before using an algorithm. Unknown, deprecated or
// misused algorithms are rejected explicitly; there is no silent fallback.

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const CRYPTO_ALGORITHM_POLICY_VERSION = 1;

export const ALLOWED_CRYPTO_ALGORITHMS = Object.freeze({
  signing: Object.freeze(["ed25519", "ml-dsa-65"]),
  encryption: Object.freeze(["aes-256-gcm"]),
  kem: Object.freeze(["ml-kem-768", "x25519"]),
  kdf: Object.freeze(["pbkdf2-sha256", "hkdf-sha256"]),
  hash: Object.freeze(["sha-256"]),
});

const ALL_ALLOWED = new Set(
  Object.values(ALLOWED_CRYPTO_ALGORITHMS).flat(),
);

const DEPRECATED_ALGORITHMS = new Set([
  "md5",
  "sha1",
  "rsa",
  "aes-128-cbc",
  "des",
  "3des",
]);

export const CRYPTO_ALGORITHM_ALLOWLIST = Object.freeze([...ALL_ALLOWED]);

export function isAllowedAlgorithm(algorithm, category) {
  if (typeof algorithm !== "string" || algorithm.length === 0) return false;
  const name = algorithm.toLowerCase();
  if (DEPRECATED_ALGORITHMS.has(name)) return false;
  if (category) {
    const list = ALLOWED_CRYPTO_ALGORITHMS[category];
    if (!Array.isArray(list)) return false;
    return list.includes(name);
  }
  return ALL_ALLOWED.has(name);
}

export function assertAlgorithmAllowed(algorithm, category) {
  if (typeof algorithm !== "string" || algorithm.length === 0) {
    const err = new Error("CRYPTO_ALGORITHM_NOT_ALLOWED: algorithm must be a non-empty string");
    err.code = "CRYPTO_ALGORITHM_NOT_ALLOWED";
    throw err;
  }
  const name = algorithm.toLowerCase();
  if (DEPRECATED_ALGORITHMS.has(name)) {
    const err = new Error("CRYPTO_ALGORITHM_DEPRECATED: " + name);
    err.code = "CRYPTO_ALGORITHM_DEPRECATED";
    throw err;
  }
  if (category) {
    const list = ALLOWED_CRYPTO_ALGORITHMS[category];
    if (!Array.isArray(list) || !list.includes(name)) {
      const err = new Error("CRYPTO_ALGORITHM_NOT_ALLOWED: " + name + " is not allowed for " + category);
      err.code = "CRYPTO_ALGORITHM_NOT_ALLOWED";
      throw err;
    }
  } else if (!ALL_ALLOWED.has(name)) {
    const err = new Error("CRYPTO_ALGORITHM_NOT_ALLOWED: " + name);
    err.code = "CRYPTO_ALGORITHM_NOT_ALLOWED";
    throw err;
  }
  return name;
}

// Aliases for callers that use different names.
export const requireAlgorithm = assertAlgorithmAllowed;
export const checkAlgorithm = isAllowedAlgorithm;

// Key usage separation: a key created for one purpose must not be used for another.
export const KEY_USAGES = Object.freeze({
  signing: "signing",
  encryption: "encryption",
  kem: "kem",
  kdf: "kdf",
});

export function assertKeyUsage(keyUsage, operation) {
  if (typeof keyUsage !== "string" || typeof operation !== "string") {
    const err = new Error("CRYPTO_KEY_USAGE_INVALID");
    err.code = "CRYPTO_KEY_USAGE_INVALID";
    throw err;
  }
  if (keyUsage !== operation) {
    const err = new Error("CRYPTO_KEY_USAGE_MISMATCH: key is for " + keyUsage + ", operation is " + operation);
    err.code = "CRYPTO_KEY_USAGE_MISMATCH";
    throw err;
  }
  return true;
}

// Unified domain separation. Canonical form: protocol|chainId|purpose|version
export function domainContext(input) {
  const { protocol, chainId, purpose, version } = input ?? {};
  if (typeof protocol !== "string" || protocol.length === 0) throw new Error("CRYPTO_DOMAIN_PROTOCOL_INVALID");
  if (typeof chainId !== "string" || chainId.length === 0) throw new Error("CRYPTO_DOMAIN_CHAIN_ID_INVALID");
  if (typeof purpose !== "string" || purpose.length === 0) throw new Error("CRYPTO_DOMAIN_PURPOSE_INVALID");
  if (version === undefined || version === null) throw new Error("CRYPTO_DOMAIN_VERSION_INVALID");
  return `${protocol}|${chainId}|${purpose}|${version}`;
}

export const domainSeparator = domainContext;
export const buildDomainSeparator = domainContext;
export const buildDomainContext = domainContext;
export function domainContextBytes(input) {
  return new TextEncoder().encode(domainContext(input));
}

// Key separation: derive a storage-encryption key from a signing seed using
// HKDF-SHA-256 with a distinct info string, so signing and storage keys differ.
export function deriveStorageKey(signingSeed, options = {}) {
  const seed = signingSeed instanceof Uint8Array ? signingSeed : new Uint8Array(signingSeed);
  if (seed.length === 0) {
    const err = new Error("CRYPTO_STORAGE_KEY_SEED_INVALID");
    err.code = "CRYPTO_STORAGE_KEY_SEED_INVALID";
    throw err;
  }
  const chainId = typeof options.chainId === "string" ? options.chainId : "";
  const info = typeof options.info === "string" && options.info.length > 0
    ? options.info
    : "snn-storage-encryption-v1|" + chainId;
  const salt = options.salt instanceof Uint8Array ? options.salt : new Uint8Array(32);
  const ikm = seed;
  const key = hkdf(sha256, ikm, salt, new TextEncoder().encode(info), 32);
  return Uint8Array.from(key);
}

export function deriveSigningKey(storageSeed, options = {}) {
  // Symmetric helper kept distinct from storage derivation by info string.
  const seed = storageSeed instanceof Uint8Array ? storageSeed : new Uint8Array(storageSeed);
  const chainId = typeof options.chainId === "string" ? options.chainId : "";
  const info = "snn-signing-v1|" + chainId;
  const salt = options.salt instanceof Uint8Array ? options.salt : new Uint8Array(32);
  return Uint8Array.from(hkdf(sha256, seed, salt, new TextEncoder().encode(info), 32));
}
