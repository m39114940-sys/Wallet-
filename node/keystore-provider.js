// Pluggable keystore provider boundary for validator signing keys.
//
// Unified interface (all providers):
//   getPublicKey()  -> current public key hex (32 bytes)
//   sign(data)      -> Uint8Array signature (64 bytes, Ed25519)
//   rotate(next?)   -> replaces the signing key; old key stays valid for verification
//                     until the rotation window ends, and stops being used for signing
//   health()        -> { ok, detail }
//
// Providers:
//   (a) "file"    = encrypted AES-256-GCM validator keyfile (current behaviour)
//   (b) "pkcs11"  = PKCS#11/HSM interface; fails closed (HSM_UNAVAILABLE) unless
//                    configured with a module and a working slot. No external package.
//   (c) "memory"  = in-process Ed25519 key for tests.
import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { decryptKeyfile, isEncryptedKeyfile } from "./keyfile.js";

export class KeystoreProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "KeystoreProviderError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new KeystoreProviderError(code, message); };
const toBytes = (data) => {
  let bytes;
  if (data instanceof Uint8Array) bytes = Buffer.from(data);
  else if (Buffer.isBuffer(data)) bytes = Buffer.from(data);
  else if (typeof data === "string" && /^[0-9a-fA-F]+$/.test(data) && data.length % 2 === 0 && data.length > 0) {
    bytes = Buffer.from(data, "hex");
  } else if (typeof data === "string") {
    bytes = Buffer.from(data, "utf8");
  } else {
    throw new KeystoreProviderError("BAD_DIGEST", "sign input must be bytes or hex/text");
  }
  if (bytes.length === 0) throw new KeystoreProviderError("BAD_DIGEST", "sign input must not be empty");
  return bytes;
};
const seedHexFromDer = (derHex) => {
  // privateKeyDer in keyfiles is the 32-byte seed hex.
  if (typeof derHex === "string" && /^[0-9a-fA-F]{64}$/.test(derHex)) return derHex.toLowerCase();
  return null;
};
const pubFromSeed = (seedHex) => {
  const der = Buffer.from("302e020100300506032b657004220420" + seedHex, "hex");
  const pk = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const spki = createPublicKey(pk).export({ format: "der", type: "spki" });
  return spki.subarray(12).toString("hex");
};
const signWithSeed = (seedHex, data) => {
  const der = Buffer.from("302e020100300506032b657004220420" + seedHex, "hex");
  const pk = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return new Uint8Array(cryptoSign(null, Buffer.from(data), pk));
};

export class MemoryKeystoreProvider {
  constructor(seedHexOrOptions, options = {}) {
    let seedHex = seedHexOrOptions;
    let opts = options;
    if (seedHexOrOptions && typeof seedHexOrOptions === "object") {
      seedHex = seedHexOrOptions.seedHex ?? seedHexOrOptions.seed ?? seedHexOrOptions.privateKey ?? seedHexOrOptions.key;
      opts = { ...seedHexOrOptions, ...options };
    }
    if (typeof seedHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(seedHex)) {
      throw new KeystoreProviderError("BAD_KEY", "seed must be 32 bytes of hex");
    }
    this.type = "memory";
    this.seedHex = seedHex.toLowerCase();
    this.publicKey = pubFromSeed(this.seedHex);
    this.rotationWindowMs = Number.isFinite(opts.rotationWindowMs) ? opts.rotationWindowMs : 60_000;
    this.previous = []; // { seedHex, publicKey, expiresAt }
    this.now = typeof opts.now === "function" ? opts.now : () => Date.now();
  }
  getPublicKey() { return this.publicKey; }
  get publicKeyHex() { return this.publicKey; }
  get publicKeys() { return [this.publicKey, ...this.previous.filter((k) => k.expiresAt > this.now()).map((k) => k.publicKey)]; }
  get verificationKeys() { return this.publicKeys; }
  async sign(data) {
    const bytes = toBytes(data);
    return signWithSeed(this.seedHex, bytes);
  }
  async rotate(next) {
    const old = { seedHex: this.seedHex, publicKey: this.publicKey, expiresAt: this.now() + this.rotationWindowMs };
    let newSeed;
    if (typeof next === "string") {
      if (!/^[0-9a-fA-F]{64}$/.test(next)) throw new KeystoreProviderError("BAD_KEY", "new seed must be 32 bytes of hex");
      newSeed = next.toLowerCase();
    } else if (next && typeof next === "object") {
      const candidate = next.seedHex ?? next.seed ?? next.privateKey ?? next.key;
      if (typeof candidate === "string" && /^[0-9a-fA-F]{64}$/.test(candidate)) newSeed = candidate.toLowerCase();
      else {
        const { privateKey } = generateKeyPairSync("ed25519");
        const der = privateKey.export({ type: "pkcs8", format: "der" });
        // der is PKCS8; extract 32-byte seed (last 32 bytes)
        newSeed = Buffer.from(der).subarray(der.length - 32).toString("hex");
      }
    } else {
      const { privateKey } = generateKeyPairSync("ed25519");
      const der = privateKey.export({ type: "pkcs8", format: "der" });
      newSeed = Buffer.from(der).subarray(der.length - 32).toString("hex");
    }
    this.previous.unshift(old);
    // prune expired
    this.previous = this.previous.filter((k) => k.expiresAt > this.now());
    this.seedHex = newSeed;
    this.publicKey = pubFromSeed(this.seedHex);
    return this.publicKey;
  }
  async verify(data, signature) {
    const bytes = toBytes(data);
    const sig = signature instanceof Uint8Array ? signature : new Uint8Array(Buffer.from(signature, "hex"));
    const keys = [this.publicKey, ...this.previous.filter((k) => k.expiresAt > this.now()).map((k) => k.publicKey)];
    const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
    for (const pk of keys) {
      try {
        const key = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(pk, "hex")]), format: "der", type: "spki" });
        if (cryptoVerify(null, bytes, key, Buffer.from(sig))) return true;
      } catch { /* continue */ }
    }
    return false;
  }
  health() { return { ok: true, detail: "memory ed25519" }; }
}

export class FileKeystoreProvider extends MemoryKeystoreProvider {
  constructor(pathOrOptions, passphrase) {
    let path, pass, opts = {};
    if (typeof pathOrOptions === "string") {
      path = pathOrOptions;
      pass = passphrase;
    } else {
      const o = pathOrOptions || {};
      path = o.path ?? o.file ?? o.keyFile ?? o.keyfile ?? o.keyPath;
      pass = o.passphrase ?? o.password ?? passphrase;
      opts = o;
    }
    if (typeof path !== "string" || path.length === 0) {
      throw new KeystoreProviderError("BAD_CONFIG", "key file path required");
    }
    if (!existsSync(path)) throw new KeystoreProviderError("NOT_FOUND", "key file not found");
    const mode = statSync(path).mode & 0o777;
    if (process.platform !== "win32" && (mode & 0o077) !== 0) {
      throw new KeystoreProviderError("BAD_PERMISSIONS", "key file must not be group/world accessible");
    }
    const raw = readFileSync(path, "utf8");
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const trimmed = raw.trim();
      if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
        parsed = { seedHex: trimmed };
      } else {
        throw new KeystoreProviderError("BAD_KEYFILE", "key file is not valid JSON");
      }
    }
    let seed = null;
    if (isEncryptedKeyfile(parsed)) {
      if (typeof pass !== "string" || pass.length === 0) throw new KeystoreProviderError("BAD_PASSPHRASE", "passphrase required");
      const opened = decryptKeyfile(parsed, pass);
      seed = seedHexFromDer(opened.privateKeyDer);
      if (!seed) throw new KeystoreProviderError("BAD_KEY", "decrypted keyfile has no usable seed");
    } else {
      // plaintext keyfile (tests only)
      const candidate = parsed.privateKeyDer ?? parsed.seedHex ?? parsed.seed ?? parsed.privateKey;
      seed = seedHexFromDer(candidate);
      if (!seed && typeof candidate === "string" && /^[0-9a-fA-F]{64}$/.test(candidate)) seed = candidate.toLowerCase();
      if (!seed) throw new KeystoreProviderError("BAD_KEY", "key file has no usable seed");
    }
    super(seed, { ...opts, rotationWindowMs: opts.rotationWindowMs });
    this.type = "file";
    this.path = path;
  }
  health() { return { ok: true, detail: `file keystore (${this.path})` }; }
}

export class Pkcs11KeystoreProvider {
  constructor(options = {}) {
    const o = (typeof options === "string") ? { modulePath: options } : (options || {});
    this.type = "pkcs11";
    this.modulePath = o.modulePath ?? o.module ?? o.library ?? o.libraryPath ?? null;
    this.slot = o.slot ?? o.slotId ?? 0;
    this.pin = o.pin ?? o.password ?? null;
    this.keyLabel = o.keyLabel ?? o.label ?? null;
    this.rotationWindowMs = Number.isFinite(o.rotationWindowMs) ? o.rotationWindowMs : 60_000;
    this.previous = [];
    this.currentPublicKey = null;
    this.now = typeof o.now === "function" ? o.now : () => Date.now();
    this._available = false;
    this._detail = "pkcs11 not configured";
    // Fail-closed probe: never load a module unless explicitly configured.
    if (typeof this.modulePath === "string" && this.modulePath.length > 0) {
      try {
        // We deliberately do not require() a native addon; only check the file exists and is readable.
        if (!existsSync(this.modulePath)) throw new Error("module not found");
        statSync(this.modulePath);
        this._available = false; // module present but no binding in this build
        this._detail = "pkcs11 module present but no native binding available";
      } catch (err) {
        this._available = false;
        this._detail = `pkcs11 unavailable: ${err.message}`;
      }
    } else {
      this._detail = "pkcs11 module not configured";
    }
  }
  get publicKey() { this._fail(); }
  _fail() { throw new KeystoreProviderError("HSM_UNAVAILABLE", this._detail); }
  getPublicKey() { this._fail(); }
  async sign() { this._fail(); }
  async rotate() { this._fail(); }
  async verify() { return false; }
  get publicKeys() { return []; }
  health() { return { ok: false, detail: this._detail, code: "HSM_UNAVAILABLE" }; }
}

export function createKeystoreProvider(type, config = {}) {
  const t = String(type ?? "").toLowerCase();
  if (t === "memory") return new MemoryKeystoreProvider(config.seedHex ?? config.seed ?? config.privateKey ?? config.key, config);
  if (t === "file") return new FileKeystoreProvider(config.path ?? config.file ?? config.keyFile ?? config.keyfile ?? config.keyPath, config.passphrase ?? config.password ?? config.pass);
  if (t === "pkcs11" || t === "hsm") return new Pkcs11KeystoreProvider(config);
  // Allow passing an options object with a `type` field.
  if (type && typeof type === "object") {
    const o = type;
    return createKeystoreProvider(o.type ?? o.provider ?? o.kind, o);
  }
  throw new KeystoreProviderError("BAD_TYPE", "unknown keystore provider type: " + String(type));
}

// Back-compat aliases matching the existing key-provider naming.
export const InMemoryKeystoreProvider = MemoryKeystoreProvider;
export const FileKeystore = FileKeystoreProvider;
export const HsmKeystoreProvider = Pkcs11KeystoreProvider;

export default {
  KeystoreProviderError,
  MemoryKeystoreProvider,
  FileKeystoreProvider,
  Pkcs11KeystoreProvider,
  createKeystoreProvider,
};
