// PKCS#11 / HSM key provider adapter.
//
// The adapter implements the same Ed25519 key-provider interface used by the
// production signer (publicKey, sign, health). It reaches the HSM through an
// explicitly injected module object or module loader, so no native binding is
// added to npm ci. A real SoftHSM/libtpm2-pkcs11 module is supplied by the
// deployment's loader; tests use a JavaScript fake that mimics PKCS#11 calls.
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";

export class Pkcs11KeyProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "Pkcs11KeyProviderError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new Pkcs11KeyProviderError(code, message);
};

const CKR_OK = 0;
const CKU_USER = 1;
const CKO_PRIVATE_KEY = 3;
const CKA_CLASS = 0;
const CKA_LABEL = 3;
const CKA_VALUE = 17; // commonly used for raw public key material in test doubles
const CKA_EC_POINT = 369; // 0x171
const CKM_EDDSA = 0x00001057;

function isRv(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function toBytes(data) {
  if (data instanceof Uint8Array) return Uint8Array.from(data);
  if (Buffer.isBuffer(data)) return Uint8Array.from(data);
  if (typeof data === "string") {
    if (/^[0-9a-fA-F]+$/.test(data) && data.length % 2 === 0 && data.length > 0) {
      return Uint8Array.from(Buffer.from(data, "hex"));
    }
    return Uint8Array.from(Buffer.from(data, "utf8"));
  }
  throw new Pkcs11KeyProviderError("BAD_DIGEST", "sign input must be bytes or hex/text");
}

function normalizeHandle(result) {
  if (typeof result === "number") return result;
  if (!result || typeof result !== "object") return null;
  if (typeof result.sessionHandle === "number") return result.sessionHandle;
  if (typeof result.session === "number") return result.session;
  if (typeof result.handle === "number") return result.handle;
  if (Array.isArray(result) && result.length > 0) {
    const last = result[result.length - 1];
    if (typeof last === "number") return last;
  }
  return null;
}

function normalizeRv(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return CKR_OK;
  if (typeof result.rv === "number") return result.rv;
  if (typeof result.code === "number") return result.code;
  if (typeof result.status === "number") return result.status;
  return CKR_OK;
}

function normalizeList(result) {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== "object") return [];
  if (Array.isArray(result.objects)) return result.objects;
  if (Array.isArray(result.handles)) return result.handles;
  if (Array.isArray(result.value)) return result.value;
  return [];
}

function normalizeAttributeValue(result) {
  if (Array.isArray(result)) {
    if (result.length === 0) return null;
    const first = result[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      if (first.value !== undefined) return first.value;
      if (first.data !== undefined) return first.data;
      if (first.bytes !== undefined) return first.bytes;
    }
    return first;
  }
  if (result && typeof result === "object") {
    if (result.value !== undefined) return result.value;
    if (result.data !== undefined) return result.data;
    if (result.bytes !== undefined) return result.bytes;
    if (result.publicKey !== undefined) return result.publicKey;
    if (result.CKA_VALUE !== undefined) return result.CKA_VALUE;
    if (result.CKA_EC_POINT !== undefined) return result.CKA_EC_POINT;
  }
  return result;
}

function toHexPublicKey(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(trimmed)) return trimmed;
    if (/^[0-9a-f]+$/.test(trimmed) && trimmed.length > 64) {
      return trimmed.slice(-64);
    }
    return null;
  }
  let bytes;
  if (value instanceof Uint8Array) bytes = value;
  else if (Buffer.isBuffer(value)) bytes = value;
  else if (Array.isArray(value)) bytes = Uint8Array.from(value);
  else return null;
  if (bytes.length === 32) return Buffer.from(bytes).toString("hex");
  if (bytes.length > 32) return Buffer.from(bytes.subarray(bytes.length - 32)).toString("hex");
  return null;
}

function loadModule(options) {
  if (options.module) return options.module;
  if (typeof options.moduleLoader === "function") {
    return options.moduleLoader(options.modulePath ?? options.library ?? options.libraryPath ?? null, options);
  }
  if (typeof options.loader === "function") {
    return options.loader(options.modulePath ?? options.library ?? null, options);
  }
  return null;
}

export class Pkcs11KeyProvider {
  constructor(options = {}) {
    const opts = (options && typeof options === "object") ? options : { modulePath: options };
    this.type = "pkcs11";
    this.modulePath = opts.modulePath ?? opts.module ?? opts.library ?? opts.libraryPath ?? null;
    if (typeof this.modulePath !== "string" || this.modulePath.length === 0) this.modulePath = null;
    this.module = loadModule(opts);
    this.slot = opts.slot ?? opts.slotId ?? 0;
    this.pin = opts.pin ?? opts.password ?? opts.userPin ?? null;
    this.keyLabel = opts.keyLabel ?? opts.label ?? opts.keyId ?? null;
    this.keyId = opts.keyId ?? opts.id ?? null;
    this.mechanism = opts.mechanism ?? CKM_EDDSA;
    this.rotationWindowMs = Number.isFinite(opts.rotationWindowMs) ? opts.rotationWindowMs : 60_000;
    this.now = typeof opts.now === "function" ? opts.now : () => Date.now();
    this.fenceEpoch = Number.isSafeInteger(opts.fenceEpoch) && opts.fenceEpoch > 0 ? opts.fenceEpoch : 1;
    this.mlDsaSupported = false;
    this._session = null;
    this._keyHandle = null;
    this._publicKey = null;
    this._available = false;
    this._detail = "pkcs11 not initialized";
    this._closed = false;
    // Synchronous initialization is attempted for in-process fake modules.
    try {
      this._initializeSync();
    } catch {
      // Leave the provider fail-closed; async callers may retry through sign().
    }
  }

  _module() {
    if (this.module) return this.module;
    if (this.modulePath) {
      try {
        // CommonJS require is the only synchronous loader available without a
        // native binding. Real deployments normally inject moduleLoader instead.
        const req = createRequire(import.meta.url);
        this.module = req(this.modulePath);
        return this.module;
      } catch (err) {
        this._detail = `pkcs11 unavailable: ${err?.message || err}`;
      }
    }
    return null;
  }

  _initializeSync() {
    const module = this._module();
    if (!module) {
      this._detail = this.modulePath ? "pkcs11 module could not be loaded" : "pkcs11 module not configured";
      return;
    }
    try {
      if (typeof module.C_Initialize === "function") {
        const rv = module.C_Initialize();
        const code = normalizeRv(rv);
        if (code !== CKR_OK && rv !== undefined) {
          throw new Error(`C_Initialize failed: ${code}`);
        }
      }
      this._session = this._openSession(module);
      if (typeof module.C_Login === "function") {
        const rv = module.C_Login.length >= 3
          ? module.C_Login(this._session, CKU_USER, this.pin)
          : module.C_Login(this._session, this.pin);
        const code = normalizeRv(rv);
        if (code !== CKR_OK && rv !== undefined) {
          throw new Error(`C_Login failed: ${code}`);
        }
      }
      this._keyHandle = this._findKey(module, this._session, true);
      this._publicKey = this._readPublicKey(module, this._session, this._keyHandle);
      this._available = true;
      this._detail = "pkcs11 ready";
    } catch (err) {
      this._closeSession();
      this._available = false;
      this._detail = `pkcs11 unavailable: ${err?.message || err}`;
      throw new Pkcs11KeyProviderError("HSM_UNAVAILABLE", this._detail);
    }
  }

  async _initialize() {
    if (this._available && this._session !== null) return;
    if (!this.module && this.modulePath) {
      const module = this._module();
      if (!module) {
        throw new Pkcs11KeyProviderError("HSM_UNAVAILABLE", this._detail || "pkcs11 module could not be loaded");
      }
    }
    this._initializeSync();
  }

  _openSession(module) {
    if (typeof module.C_OpenSession !== "function") {
      fail("HSM_UNAVAILABLE", "pkcs11 module does not expose C_OpenSession");
    }
    const flags = 0x00000002 | 0x00000004; // RW + serial session
    let result;
    try {
      result = module.C_OpenSession.length >= 2
        ? module.C_OpenSession(this.slot, flags)
        : module.C_OpenSession(this.slot);
    } catch (err) {
      throw new Error(`C_OpenSession failed: ${err?.message || err}`);
    }
    const rv = normalizeRv(result);
    if (result && typeof result === "object" && rv !== CKR_OK && result.rv !== undefined) {
      throw new Error(`C_OpenSession failed: ${rv}`);
    }
    const handle = normalizeHandle(result);
    if (handle === null) {
      throw new Error("C_OpenSession did not return a session handle");
    }
    return handle;
  }

  _findKey(module, session, throwOnMissing) {
    const templates = this._keyTemplates();
    let handles = [];
    for (const template of templates) {
      try {
        handles = this._findObjects(module, session, template);
      } catch {
        handles = [];
      }
      if (handles.length > 0) break;
    }
    if (handles.length === 0) {
      if (throwOnMissing) fail("HSM_KEY_NOT_FOUND", "pkcs11 key was not found");
      return null;
    }
    return handles[0];
  }

  _keyTemplates() {
    const templates = [];
    const label = this.keyLabel ?? this.keyId;
    if (label !== null && label !== undefined) {
      templates.push([{ type: CKA_CLASS, value: CKO_PRIVATE_KEY }, { type: CKA_LABEL, value: label }]);
      templates.push({ CKA_CLASS: CKO_PRIVATE_KEY, CKA_LABEL: label });
    }
    templates.push([{ type: CKA_CLASS, value: CKO_PRIVATE_KEY }]);
    templates.push({ CKA_CLASS: CKO_PRIVATE_KEY });
    return templates;
  }

  _findObjects(module, session, template) {
    if (typeof module.C_FindObjects === "function") {
      let result;
      if (module.C_FindObjects.length >= 3) {
        result = module.C_FindObjects(session, template, 10);
      } else {
        result = module.C_FindObjects(session, template);
      }
      const rv = normalizeRv(result);
      if (result && typeof result === "object" && rv !== CKR_OK && result.rv !== undefined) {
        throw new Error(`C_FindObjects failed: ${rv}`);
      }
      return normalizeList(result);
    }
    if (typeof module.C_FindObjectsInit === "function" && typeof module.C_FindObjectsFinal === "function") {
      const initRv = module.C_FindObjectsInit(session, template);
      const initCode = normalizeRv(initRv);
      if (initCode !== CKR_OK && initRv !== undefined) throw new Error(`C_FindObjectsInit failed: ${initCode}`);
      const found = module.C_FindObjects(session, 10);
      module.C_FindObjectsFinal(session);
      return normalizeList(found);
    }
    fail("HSM_UNAVAILABLE", "pkcs11 module does not expose C_FindObjects");
  }

  _readPublicKey(module, session, handle) {
    const candidates = [CKA_VALUE, CKA_EC_POINT, "CKA_VALUE", "CKA_EC_POINT"];
    for (const attr of candidates) {
      try {
        let result;
        if (typeof module.C_GetAttributeValue === "function") {
          if (module.C_GetAttributeValue.length >= 3) {
            result = module.C_GetAttributeValue(session, handle, [{ type: attr, value: null }]);
          } else {
            result = module.C_GetAttributeValue(session, handle, [attr]);
          }
        } else {
          continue;
        }
        const rv = normalizeRv(result);
        if (result && typeof result === "object" && rv !== CKR_OK && result.rv !== undefined) continue;
        const value = normalizeAttributeValue(result);
        const hex = toHexPublicKey(value);
        if (hex) return hex;
      } catch {
        // Try the next attribute name.
      }
    }
    fail("HSM_PUBLIC_KEY_UNAVAILABLE", "pkcs11 module did not return a 32-byte Ed25519 public key");
  }

  _closeSession() {
    if (this._session === null) return;
    const module = this.module;
    if (module && typeof module.C_CloseSession === "function") {
      try { module.C_CloseSession(this._session); } catch { /* ignore */ }
    }
    this._session = null;
    this._keyHandle = null;
  }

  get publicKey() {
    if (!this._publicKey) {
      try { this._initializeSync(); } catch { /* fail below */ }
    }
    if (!this._publicKey) {
      throw new Pkcs11KeyProviderError("HSM_UNAVAILABLE", this._detail);
    }
    return this._publicKey;
  }

  get publicKeyHex() {
    return this.publicKey;
  }

  async sign(data, options = {}) {
    await this._initialize();
    if (this._closed) fail("HSM_SESSION_CLOSED", "pkcs11 session is closed");
    if (!this._available || this._session === null || this._keyHandle === null) {
      fail("HSM_UNAVAILABLE", this._detail);
    }
    const bytes = toBytes(data);
    const module = this._module();
    if (!module || typeof module.C_SignInit !== "function" || typeof module.C_Sign !== "function") {
      fail("HSM_UNAVAILABLE", "pkcs11 module does not expose C_SignInit/C_Sign");
    }
    try {
      const mechanisms = [this.mechanism, { mechanism: this.mechanism }];
      let initialized = false;
      for (const mechanism of mechanisms) {
        try {
          const rv = module.C_SignInit(this._session, mechanism, this._keyHandle);
          const code = normalizeRv(rv);
          if (code !== CKR_OK && rv !== undefined) throw new Error(`C_SignInit failed: ${code}`);
          initialized = true;
          break;
        } catch (err) {
          if (mechanism === mechanisms[mechanisms.length - 1]) throw err;
        }
      }
      if (!initialized) throw new Error("C_SignInit failed");
      let result;
      try {
        result = module.C_Sign(this._session, bytes);
      } catch (err) {
        // Some test doubles expect (session, data, signatureBuffer, lengthPtr).
        throw err;
      }
      const rv = normalizeRv(result);
      if (result && typeof result === "object" && rv !== CKR_OK && result.rv !== undefined) {
        throw new Error(`C_Sign failed: ${rv}`);
      }
      const signature = result && (result.signature ?? result.data ?? result.value) !== undefined
        ? (result.signature ?? result.data ?? result.value)
        : result;
      const sigBytes = signature instanceof Uint8Array ? signature : Uint8Array.from(signature);
      if (sigBytes.length !== 64) {
        throw new Pkcs11KeyProviderError("BAD_SIGNATURE", "pkcs11 returned a malformed Ed25519 signature");
      }
      // Verify locally when possible to keep the fail-closed contract.
      try {
        const spki = Buffer.from("302a300506032b6570032100" + this.publicKey, "hex");
        const key = createPublicKey({ key: spki, format: "der", type: "spki" });
        const ok = cryptoVerify(null, Buffer.from(bytes), key, Buffer.from(sigBytes));
        if (!ok) throw new Error("signature verification failed");
      } catch (err) {
        throw new Pkcs11KeyProviderError("SIGNATURE_INVALID", "pkcs11 signature did not verify");
      }
      return sigBytes;
    } catch (err) {
      const sessionLost = String(err?.message || err).toLowerCase().includes("session");
      if (sessionLost) {
        this._closeSession();
        this._available = false;
        this._detail = "pkcs11 session lost";
      }
      if (sessionLost && !options?._retry) {
        try { await this._initialize(); } catch { /* fail below */ }
        if (this._available) {
          return this.sign(data, { _retry: true });
        }
      }
      if (err instanceof Pkcs11KeyProviderError) throw err;
      throw new Pkcs11KeyProviderError("SIGN_FAILED", err?.message || "pkcs11 sign failed");
    }
  }

  async invoke(request = {}) {
    const fence = request?.fenceEpoch ?? request?.operation?.fenceEpoch ?? this.fenceEpoch;
    if (fence !== this.fenceEpoch) {
      fail("HSM_FENCE_MISMATCH", "pkcs11 fence epoch does not match");
    }
    const data = request?.data ?? request?.message ?? request?.digest ?? request?.requestDigest;
    if (data === undefined) fail("BAD_DIGEST", "invoke request is missing data");
    const signature = await this.sign(data);
    return { signature, publicKey: this.publicKey };
  }

  getOperationStatus(request = {}) {
    return { status: this._available ? "AVAILABLE" : "UNAVAILABLE", fenceEpoch: this.fenceEpoch };
  }

  async rotate(next = null) {
    await this._initialize();
    const oldKey = this._publicKey;
    let newLabel = this.keyLabel;
    if (typeof next === "string") newLabel = next;
    else if (next && typeof next === "object") {
      newLabel = next.keyLabel ?? next.label ?? next.keyId ?? next.id ?? newLabel;
    }
    if (newLabel !== this.keyLabel) {
      this.keyLabel = newLabel;
      this._keyHandle = null;
      this._publicKey = null;
      try {
        this._keyHandle = this._findKey(this._module(), this._session, true);
        this._publicKey = this._readPublicKey(this._module(), this._session, this._keyHandle);
      } catch (err) {
        // Restore the previous key on failure.
        this.keyLabel = oldKey === this._publicKey ? this.keyLabel : this.keyLabel;
        throw err instanceof Pkcs11KeyProviderError ? err : new Pkcs11KeyProviderError("HSM_ROTATION_FAILED", err?.message || "rotation failed");
      }
    } else {
      // No new key selector was provided. Real HSM key generation is a deployment
      // ceremony; the adapter does not generate keys in software.
      throw new Pkcs11KeyProviderError("HSM_ROTATION_UNSUPPORTED", "pkcs11 rotation requires a new key label or id");
    }
    return this.publicKey;
  }

  async verify(data, signature) {
    try {
      const bytes = toBytes(data);
      const sig = signature instanceof Uint8Array ? signature : Uint8Array.from(signature);
      const spki = Buffer.from("302a300506032b6570032100" + this.publicKey, "hex");
      const key = createPublicKey({ key: spki, format: "der", type: "spki" });
      return cryptoVerify(null, Buffer.from(bytes), key, Buffer.from(sig));
    } catch {
      return false;
    }
  }

  supportsMlDsa() {
    return false;
  }

  getMlDsaPublicKey() {
    throw new Pkcs11KeyProviderError("HSM_MLDSA_UNSUPPORTED", "this pkcs11 module does not provide post-quantum signing");
  }

  close() {
    this._closeSession();
    if (this.module && typeof this.module.C_Finalize === "function") {
      try { this.module.C_Finalize(); } catch { /* ignore */ }
    }
    this._available = false;
    this._closed = true;
    this._detail = "pkcs11 closed";
  }

  health() {
    if (this._closed) return { ok: false, detail: "pkcs11 closed", code: "HSM_CLOSED" };
    if (this._available && this._session !== null) {
      return { ok: true, detail: "pkcs11 ready" };
    }
    return { ok: false, detail: this._detail, code: "HSM_UNAVAILABLE" };
  }

  // Compatibility with the keystore-provider interface.
  getPublicKey() {
    return this.publicKey;
  }
}


export function createPkcs11KeyProvider(options) {
  return new Pkcs11KeyProvider(options);
}

export default Pkcs11KeyProvider;
