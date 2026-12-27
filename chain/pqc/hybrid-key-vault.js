// Encrypted-at-rest vault for hybrid Ed25519 + ML-DSA-65 key material.
//
// Uses the same construction as the wallet keystore (js/keystore.js):
// PBKDF2-SHA256 (600,000 iterations default) derives an AES-256-GCM key from the passphrase.
// The vault stores only public keys, KDF parameters, IV and ciphertext. Secret keys never
// appear in plaintext in the vault object, logs or error messages.
// Feature-gated like chain/pqc/hybrid-signature.js: off by default.
import {
  HYBRID_SIGNATURE_VERSION,
  HYBRID_SIGNATURE_SUITE,
  generateHybridKeyPair,
  validateHybridKeyPair,
  HYBRID_SIGNATURE_FLAG,
  isHybridSignatureEnabled,
} from "./hybrid-signature.js";

export const DEFAULT_ITERATIONS = 600_000;
export const MIN_ITERATIONS = 100_000;
export const MAX_ITERATIONS = 1_000_000;
export const MAX_PASSPHRASE_LENGTH = 256;
export const MAX_VAULT_BYTES = 20_000;
export const VAULT_FORMAT = "snn-pqc-key-vault";
export const VAULT_VERSION = 1;

const encoder = new TextEncoder();
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_SALT = /^[0-9a-f]{32}$/;
const HEX_IV = /^[0-9a-f]{24}$/;
const VAULT_KEYS = ["format", "version", "suite", "ed25519PublicKey", "mldsa65PublicKey", "kdf", "cipher"];
const KDF_KEYS = ["name", "hash", "iterations", "salt"];
const CIPHER_KEYS = ["name", "iv", "data"];
const PLAINTEXT_BYTES = 32 + 32 + 4032 + 1952; // seed, ed public, ML-DSA secret, ML-DSA public
const CIPHERTEXT_BYTES = PLAINTEXT_BYTES + 16; // AES-GCM tag
const HEX_CIPHERTEXT = new RegExp(`^[0-9a-f]{${CIPHERTEXT_BYTES * 2}}$`);

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function sameKeys(value, expected) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join() === [...expected].sort().join();
}

function requireEnabled(options) {
  const explicit = options?.enabled;
  if (explicit === true) return;
  if (explicit === undefined && isHybridSignatureEnabled()) return;
  fail("HYBRID_SIGNATURE_DISABLED", "hybrid signatures are disabled; enable the feature flag explicitly");
}

async function deriveWrappingKey(passphrase, salt, iterations) {
  const base = await globalThis.crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return globalThis.crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function passphraseOf(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length === 0 || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    fail("HYBRID_KEY_VAULT_PASSPHRASE", "passphrase must be a non-empty string within the length limit");
  }
}

function iterationsOf(value) {
  if (!Number.isInteger(value) || value < MIN_ITERATIONS || value > MAX_ITERATIONS) {
    fail("HYBRID_KEY_VAULT_KDF", "KDF iteration count is out of range");
  }
  return value;
}

function encodePlaintext(keyPair) {
  const { edSeed, edPublic, mlSecret, mlPublic } = validateHybridKeyPair(keyPair);
  const out = new Uint8Array(PLAINTEXT_BYTES);
  let offset = 0;
  out.set(edSeed, offset);
  offset += 32;
  out.set(edPublic, offset);
  offset += 32;
  out.set(mlSecret, offset);
  offset += 4032;
  out.set(mlPublic, offset);
  return out;
}

function decodePlaintext(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== PLAINTEXT_BYTES) {
    fail("HYBRID_KEY_VAULT_CORRUPT", "decrypted key material has an invalid length");
  }
  let offset = 0;
  const edSeed = Uint8Array.from(bytes.subarray(offset, offset + 32));
  offset += 32;
  const edPublic = Uint8Array.from(bytes.subarray(offset, offset + 32));
  offset += 32;
  const mlSecret = Uint8Array.from(bytes.subarray(offset, offset + 4032));
  offset += 4032;
  const mlPublic = Uint8Array.from(bytes.subarray(offset, offset + 1952));
  const keyPair = {
    version: HYBRID_SIGNATURE_VERSION,
    suite: HYBRID_SIGNATURE_SUITE,
    ed25519: { seed: edSeed, publicKey: edPublic },
    mldsa65: { secretKey: mlSecret, publicKey: mlPublic },
  };
  validateHybridKeyPair(keyPair);
  return keyPair;
}

// Encrypts key material into a strict, versioned vault object safe to store as JSON.
export async function lockHybridKeyPair(keyPair, passphrase, options = {}) {
  requireEnabled(options);
  passphraseOf(passphrase);
  const iterations = iterationsOf(options.iterations ?? DEFAULT_ITERATIONS);
  const plaintext = encodePlaintext(keyPair);
  try {
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveWrappingKey(passphrase, salt, iterations);
    const cipher = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
    if (cipher.length !== CIPHERTEXT_BYTES) fail("HYBRID_KEY_VAULT_ENCRYPT", "encrypted key material has an invalid length");
    return {
      format: VAULT_FORMAT,
      version: VAULT_VERSION,
      suite: HYBRID_SIGNATURE_SUITE,
      ed25519PublicKey: Buffer.from(keyPair.ed25519.publicKey).toString("hex"),
      mldsa65PublicKey: Buffer.from(keyPair.mldsa65.publicKey).toString("hex"),
      kdf: {
        name: "PBKDF2",
        hash: "SHA-256",
        iterations,
        salt: Buffer.from(salt).toString("hex"),
      },
      cipher: {
        name: "AES-256-GCM",
        iv: Buffer.from(iv).toString("hex"),
        data: Buffer.from(cipher).toString("hex"),
      },
    };
  } finally {
    plaintext.fill(0);
  }
}

export function parseHybridKeyVault(input) {
  let data = input;
  if (typeof input === "string") {
    if (input.length === 0 || encoder.encode(input).length > MAX_VAULT_BYTES) {
      fail("HYBRID_KEY_VAULT_INVALID", "key vault file is invalid or too large");
    }
    try {
      data = JSON.parse(input);
    } catch {
      fail("HYBRID_KEY_VAULT_INVALID", "key vault is not valid JSON");
    }
  }
  const valid = sameKeys(data, VAULT_KEYS) &&
    data.format === VAULT_FORMAT &&
    data.version === VAULT_VERSION &&
    data.suite === HYBRID_SIGNATURE_SUITE &&
    typeof data.ed25519PublicKey === "string" && HEX_32.test(data.ed25519PublicKey) &&
    typeof data.mldsa65PublicKey === "string" && /^[0-9a-f]{3904}$/.test(data.mldsa65PublicKey) &&
    sameKeys(data.kdf, KDF_KEYS) &&
    data.kdf.name === "PBKDF2" && data.kdf.hash === "SHA-256" &&
    Number.isInteger(data.kdf.iterations) && data.kdf.iterations >= MIN_ITERATIONS && data.kdf.iterations <= MAX_ITERATIONS &&
    typeof data.kdf.salt === "string" && HEX_SALT.test(data.kdf.salt) &&
    sameKeys(data.cipher, CIPHER_KEYS) &&
    data.cipher.name === "AES-256-GCM" &&
    typeof data.cipher.iv === "string" && HEX_IV.test(data.cipher.iv) &&
    typeof data.cipher.data === "string" && HEX_CIPHERTEXT.test(data.cipher.data);
  if (!valid) fail("HYBRID_KEY_VAULT_INVALID", "key vault shape is invalid");
  return data;
}

// Decrypts and validates the vault. Wrong passphrase and tampering give the same generic error.
export async function unlockHybridKeyVault(vault, passphrase, options = {}) {
  requireEnabled(options);
  const parsed = parseHybridKeyVault(vault);
  passphraseOf(passphrase);
  const key = await deriveWrappingKey(passphrase, Buffer.from(parsed.kdf.salt, "hex"), parsed.kdf.iterations);
  let plain = null;
  try {
    try {
      const decrypted = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: Buffer.from(parsed.cipher.iv, "hex") },
        key,
        Buffer.from(parsed.cipher.data, "hex"),
      );
      plain = new Uint8Array(decrypted);
    } catch {
      fail("HYBRID_KEY_VAULT_DECRYPT_FAILED", "passphrase is wrong or key vault is tampered");
    }
    const keyPair = decodePlaintext(plain);
    if (Buffer.from(keyPair.ed25519.publicKey).toString("hex") !== parsed.ed25519PublicKey ||
        Buffer.from(keyPair.mldsa65.publicKey).toString("hex") !== parsed.mldsa65PublicKey) {
      fail("HYBRID_KEY_VAULT_MISMATCH", "decrypted keys do not match the vault public keys");
    }
    return keyPair;
  } finally {
    if (plain !== null) plain.fill(0);
  }
}

// Convenience helper: create a fresh hybrid key pair and return it already encrypted.
export async function createLockedHybridKeyPair(passphrase, options = {}) {
  requireEnabled(options);
  const keyPair = generateHybridKeyPair(options);
  try {
    const vault = await lockHybridKeyPair(keyPair, passphrase, options);
    return { vault, ed25519PublicKey: Buffer.from(keyPair.ed25519.publicKey).toString("hex"), mldsa65PublicKey: Buffer.from(keyPair.mldsa65.publicKey).toString("hex") };
  } finally {
    keyPair.ed25519.seed.fill(0);
    keyPair.mldsa65.secretKey.fill(0);
  }
}

export { HYBRID_SIGNATURE_FLAG };
