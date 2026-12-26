// Key provider boundary. A signer asks a provider for a public key and a signature;
// the private key never leaves the provider.
//
// Scope: Ed25519 keys held in the node process (memory) or read from a hex seed
// file, plus an external process provider (the seam a PKCS#11 / HSM agent plugs into).
// Providers are wired into validator signing via signMessageWithKeyProvider().
// A provider signs the raw message bytes (Ed25519 signs the message, no prehash),
// so its signatures verify with verifyText() like every other validator signature.
// See docs/AUDIT-2026-12-17-gap-matrix.md §26, §29.
import { readFileSync, existsSync, statSync } from "node:fs";
import { Pkcs11KeyProvider, createPkcs11KeyProvider, Pkcs11KeyProviderError } from "./key-provider-pkcs11.js";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

const PKCS8_ED25519_PREFIX = "302e020100300506032b657004220420";
const SPKI_ED25519_PREFIX = "302a300506032b6570032100";
const SEED_HEX = /^[0-9a-fA-F]{64}$/;
const SIG_HEX = /^[0-9a-fA-F]{128}$/;

export class KeyProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "KeyProviderError";
    this.code = code;
  }
}

function keyObjectFromSeed(seedHex) {
  const der = Buffer.from(PKCS8_ED25519_PREFIX + seedHex, "hex");
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

function rawPublicKey(privateKey) {
  const der = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return der.subarray(SPKI_ED25519_PREFIX.length / 2).toString("hex");
}

function toSignBytes(data) {
  let bytes;
  if (data instanceof Uint8Array) bytes = Buffer.from(data);
  else if (typeof data === "string" && /^[0-9a-fA-F]+$/.test(data) && data.length % 2 === 0) {
    bytes = Buffer.from(data, "hex");
  } else {
    throw new KeyProviderError("BAD_DIGEST", "sign input must be bytes or an even-length hex string");
  }
  if (bytes.length === 0) throw new KeyProviderError("BAD_DIGEST", "sign input must not be empty");
  return bytes;
}

class Ed25519KeyProvider {
  constructor(seedHex, detail) {
    const privateKey = keyObjectFromSeed(seedHex);
    this.#privateKey = privateKey;
    this.#publicKeyHex = rawPublicKey(privateKey);
    this.#detail = detail;
  }
  #privateKey;
  #publicKeyHex;
  #detail;

  get publicKey() {
    return this.#publicKeyHex;
  }

  async sign(data) {
    const bytes = toSignBytes(data);
    return new Uint8Array(cryptoSign(null, bytes, this.#privateKey));
  }

  health() {
    return { ok: true, detail: this.#detail };
  }
}

export class InMemoryKeyProvider extends Ed25519KeyProvider {
  constructor(seedHex) {
    if (typeof seedHex !== "string" || !SEED_HEX.test(seedHex)) {
      throw new KeyProviderError("BAD_KEY", "seed must be 32 bytes of hex");
    }
    super(seedHex, "in-memory ed25519");
  }
}

export class LocalFileKeyProvider extends Ed25519KeyProvider {
  constructor(path) {
    if (typeof path !== "string" || path.length === 0) throw new KeyProviderError("BAD_CONFIG", "key file path required");
    if (!existsSync(path)) throw new KeyProviderError("NOT_FOUND", "key file not found");
    const mode = statSync(path).mode & 0o777;
    if (process.platform !== "win32" && (mode & 0o077) !== 0) throw new KeyProviderError("BAD_PERMISSIONS", "key file must not be group/world accessible");
    const raw = readFileSync(path, "utf8").trim();
    if (!SEED_HEX.test(raw)) throw new KeyProviderError("BAD_KEY", "key file must contain a 32-byte hex seed");
    super(raw, "local file ed25519");
    this.path = path;
  }
}

export class ExternalKeyProvider {
  constructor(command, args = []) {
    if (typeof command !== "string" || command.length === 0) throw new KeyProviderError("BAD_CONFIG", "command required");
    this.command = command;
    this.args = args;
    this.#publicKey = null;
  }
  #publicKey;

  get publicKey() {
    if (this.#publicKey !== null) return this.#publicKey;
    let out;
    try {
      out = execFileSync(this.command, [...this.args, "pubkey"], { encoding: "utf8", timeout: 5000 }).trim();
    } catch (err) {
      throw new KeyProviderError("UNAVAILABLE", "external key provider unavailable: " + err.message);
    }
    if (!/^[0-9a-fA-F]{64}$/.test(out)) throw new KeyProviderError("BAD_KEY", "external provider returned a malformed public key");
    this.#publicKey = out.toLowerCase();
    return this.#publicKey;
  }

  async sign(data) {
    const hex = toSignBytes(data).toString("hex");
    let out;
    try {
      out = execFileSync(this.command, [...this.args, "sign", hex], { encoding: "utf8", timeout: 10000 }).trim();
    } catch (err) {
      throw new KeyProviderError("SIGN_FAILED", "external key provider refused or failed: " + err.message);
    }
    if (!SIG_HEX.test(out)) throw new KeyProviderError("BAD_SIGNATURE", "external provider returned a malformed signature");
    return new Uint8Array(Buffer.from(out, "hex"));
  }

  health() {
    try {
      execFileSync(this.command, [...this.args, "health"], { encoding: "utf8", timeout: 5000 });
      return { ok: true, detail: "external provider healthy" };
    } catch (err) {
      return { ok: false, detail: err.message || String(err) };
    }
  }
}

export function createKeyProvider(type, config = {}) {
  if (type === "memory") return new InMemoryKeyProvider(config.seedHex);
  if (type === "local-file") return new LocalFileKeyProvider(config.path);
  if (type === "external") return new ExternalKeyProvider(config.command, config.args);
  if (type === "pkcs11" || type === "hsm" || type === "pkcs#11") return new Pkcs11KeyProvider(config);
  throw new KeyProviderError("BAD_TYPE", "unknown key provider type: " + String(type));
}

// Test helper: verify a signature with a provider public key, the way an external
// verifier would. Kept here so the provider test does not need its own key plumbing.
export function verifyWithPublicKey(publicKeyHex, data, signature) {
  const spki = Buffer.from(SPKI_ED25519_PREFIX + publicKeyHex, "hex");
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  return cryptoVerify(null, toSignBytes(data), key, Buffer.from(signature));
}

// Bridge a key provider into the validator signer journal's signMessage contract.
// Returns an async (message) => signatureHex function. The provider signs the UTF-8
// message bytes (Ed25519, no prehash), exactly like signText(), and the result is
// verified with verifyWithPublicKey before it is returned. Any verification
// failure throws a KeyProviderError and no signature is returned.
export function signMessageWithKeyProvider(provider) {
  if (!provider || typeof provider !== "object" ||
      typeof provider.sign !== "function" ||
      typeof provider.publicKey !== "string" ||
      !/^[0-9a-fA-F]{64}$/.test(provider.publicKey)) {
    throw new KeyProviderError("BAD_PROVIDER", "key provider is invalid");
  }
  const publicKey = provider.publicKey.toLowerCase();
  return async (message) => {
    if (typeof message !== "string" || message.length === 0) {
      throw new KeyProviderError("BAD_MESSAGE", "message must be a non-empty string");
    }
    const messageBytes = new Uint8Array(Buffer.from(message, "utf8"));
    let rawSignature;
    try {
      rawSignature = await provider.sign(messageBytes);
    } catch (err) {
      if (err instanceof KeyProviderError) throw err;
      throw new KeyProviderError("SIGN_FAILED", "key provider sign failed: " + (err?.message || err));
    }
    const sigBytes = rawSignature instanceof Uint8Array
      ? rawSignature : new Uint8Array(rawSignature);
    const sigHex = Buffer.from(sigBytes).toString("hex");
    if (!/^[0-9a-f]{128}$/.test(sigHex)) {
      throw new KeyProviderError("BAD_SIGNATURE", "key provider returned a malformed signature");
    }
    let ok;
    try {
      ok = verifyWithPublicKey(publicKey, messageBytes, sigBytes);
    } catch (err) {
      throw new KeyProviderError("VERIFY_FAILED", "signature verification failed: " + (err?.message || err));
    }
    if (!ok) {
      throw new KeyProviderError("SIGNATURE_INVALID", "key provider signature did not verify");
    }
    return sigHex;
  };
}

export { Pkcs11KeyProvider, createPkcs11KeyProvider, Pkcs11KeyProviderError };
