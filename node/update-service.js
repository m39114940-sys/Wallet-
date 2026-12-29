// Durable, fail-closed verification of signed update metadata.
//
// This service wires node/update-trust.js (pure verification) into a real node
// path: it reads update metadata from a local file or a caller-supplied reader
// (no network in this batch), verifies it with verifyUpdateTrust, and persists
// the outcome (last accepted version, last metadata hash, last check time) to a
// durable JSON state file. It never applies an update: a failed or rejected
// metadata throws an UpdateServiceError carrying a known code instead of killing
// the process.
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { verifyUpdateTrust, UpdateTrustError } from "./update-trust.js";
import { sha256Hex, canonicalJson } from "../chain/crypto.js";

export const UPDATE_SERVICE_STATE_VERSION = 1;
export class UpdateServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UpdateServiceError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new UpdateServiceError(code, message); };

function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function isInt(v, min = 0) { return Number.isSafeInteger(v) && v >= min; }

function syncDirectory(path) {
  if (process.platform === "win32") return;
  try {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* best effort */ }
}

function atomicWrite(filePath, value) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.update-service.${randomUUID()}.tmp`);
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      const bytes = Buffer.from(JSON.stringify(value), "utf8");
      let offset = 0;
      while (offset < bytes.length) {
        const count = writeSync(fd, bytes, offset, bytes.length - offset);
        if (count <= 0) throw new Error("short write");
        offset += count;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    let lastRenameError;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmp, filePath);
        lastRenameError = null;
        break;
      } catch (err) {
        lastRenameError = err;
        if (attempt < 4 && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
          const sab = new SharedArrayBuffer(4);
          Atomics.wait(new Int32Array(sab), 0, 0, (attempt + 1) * 10);
          continue;
        }
        break;
      }
    }
    if (lastRenameError) throw lastRenameError;
    syncDirectory(dir);
  } finally {
    try { unlinkSync(tmp); } catch { /* already renamed or gone */ }
  }
}

function validateState(parsed) {
  if (!isObject(parsed)) return false;
  if (parsed.schemaVersion !== UPDATE_SERVICE_STATE_VERSION) return false;
  if (parsed.lastAcceptedVersion !== null && !isInt(parsed.lastAcceptedVersion, 0)) return false;
  if (parsed.lastMetadataHash !== null && typeof parsed.lastMetadataHash !== "string") return false;
  if (parsed.lastCheckAt !== null && !isInt(parsed.lastCheckAt, 0)) return false;
  if (parsed.expiresAt !== null && !isInt(parsed.expiresAt, 0)) return false;
  if (typeof parsed.status !== "string" || parsed.status.length === 0) return false;
  if (parsed.lastError !== null && typeof parsed.lastError !== "string") return false;
  return true;
}

export class UpdateService {
  constructor(options = {}) {
    const o = typeof options === "string" ? { statePath: options } : (options || {});
    this.dataDir = o.dataDir ? resolve(o.dataDir) : null;
    this.statePath = o.statePath ?? o.path ?? o.filePath ?? o.file ?? o.stateFile ??
      (this.dataDir ? join(this.dataDir, "update-trust.json") : null);
    if (typeof this.statePath !== "string" || this.statePath.length === 0) {
      throw new TypeError("update service state path is required");
    }
    this.storageLock = o.storageLock ?? null;
    this.trustedKeys = o.trustedKeys ?? o.keys ?? o.rootKeys ?? null;
    this.metadataPath = o.metadataPath ?? o.metadataFile ?? null;
    this.readMetadata = typeof o.readMetadata === "function" ? o.readMetadata
      : (typeof o.metadataReader === "function" ? o.metadataReader : null);
    this.now = typeof o.now === "function" ? o.now : () => Date.now();
    this.state = null;
    this.loaded = false;
  }

  _assertLock() {
    if (this.storageLock && typeof this.storageLock.assertHeld === "function") this.storageLock.assertHeld();
  }

  load() {
    this._assertLock();
    if (!existsSync(this.statePath)) {
      this.state = null;
      this.loaded = true;
      return this.state;
    }
    const stat = lstatSync(this.statePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      fail("UPDATE_SERVICE_STATE_INVALID", "Update service state file must be a regular file.");
    }
    let raw;
    try {
      raw = readFileSync(this.statePath, "utf8");
    } catch (error) {
      fail("UPDATE_SERVICE_STATE_READ_FAILED", "Could not read update service state file.");
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail("UPDATE_SERVICE_STATE_CORRUPT", "Update service state file is corrupt.");
    }
    if (!validateState(parsed) || JSON.stringify(parsed) !== raw) {
      fail("UPDATE_SERVICE_STATE_CORRUPT", "Update service state file is corrupt.");
    }
    this.state = parsed;
    this.loaded = true;
    return this.state;
  }

  _ensureLoaded() {
    if (!this.loaded) this.load();
  }

  status() {
    this._ensureLoaded();
    const s = this.state;
    return {
      version: s?.lastAcceptedVersion ?? null,
      lastAcceptedVersion: s?.lastAcceptedVersion ?? null,
      expiresAt: s?.expiresAt ?? null,
      lastCheckAt: s?.lastCheckAt ?? null,
      status: s?.status ?? "unknown",
      lastMetadataHash: s?.lastMetadataHash ?? null,
      lastError: s?.lastError ?? null,
    };
  }

  _readMetadataSource() {
    if (typeof this.readMetadata === "function") {
      const value = this.readMetadata();
      return value && typeof value.then === "function" ? value : Promise.resolve(value);
    }
    if (typeof this.metadataPath === "string" && this.metadataPath.length > 0) {
      const raw = readFileSync(this.metadataPath, "utf8");
      return Promise.resolve(JSON.parse(raw));
    }
    fail("UPDATE_SERVICE_NO_METADATA", "No update metadata source configured.");
  }

  async _normalizeMetadata(args) {
    if (args.length === 0) {
      return this._readMetadataSource();
    }
    let metadata;
    let options = {};
    const first = args[0];
    if (typeof first === "function") {
      metadata = await first();
    } else if (typeof first === "string") {
      const raw = readFileSync(first, "utf8");
      metadata = JSON.parse(raw);
    } else if (isObject(first)) {
      if (first.metadata !== undefined || first.root !== undefined) {
        metadata = first.metadata !== undefined ? first.metadata : first.root;
        for (const [k, v] of Object.entries(first)) {
          if (k !== "metadata" && k !== "root") options[k] = v;
        }
      } else {
        metadata = first;
      }
    }
    if (args.length > 1 && isObject(args[1])) {
      options = { ...options, ...args[1] };
    }
    if (metadata === undefined) {
      fail("UPDATE_SERVICE_METADATA_INVALID", "Update metadata must be an object.");
    }
    return { metadata, options };
  }

  async check(...args) {
    this._ensureLoaded();
    const normalized = await this._normalizeMetadata(args);
    const metadata = isObject(normalized) && normalized.metadata !== undefined ? normalized.metadata : normalized;
    const options = isObject(normalized) && normalized.options ? normalized.options : {};
    if (!isObject(metadata)) {
      fail("UPDATE_SERVICE_METADATA_INVALID", "Update metadata must be an object.");
    }

    const now = isInt(options.now, 0) ? options.now : this.now();
    const trustedKeys = options.trustedKeys ?? options.keys ?? options.rootKeys ?? this.trustedKeys ??
      metadata.trustedKeys ?? metadata.rootKeys ?? metadata.keys;
    const knownVersion = this.state?.lastAcceptedVersion ?? options.knownVersion ?? options.lastVersion ??
      options.previousVersion ?? options.known;
    const minVersion = options.minVersion;

    const verifyOpts = {
      ...options,
      now,
      trustedKeys,
      knownVersion,
      minVersion,
    };
    // remove files from options spread confusion: pass files separately if present
    const files = options.files ?? options.targets ?? options.paths ?? metadata.files ?? metadata.targets ?? metadata.paths;

    let verifyError = null;
    try {
      if (files !== undefined && files !== null) {
        verifyUpdateTrust(metadata, files, verifyOpts);
      } else {
        verifyUpdateTrust(metadata, verifyOpts);
      }
    } catch (error) {
      verifyError = error;
    }

    if (verifyError) {
      const code = verifyError?.code ?? "UPDATE_TRUST_FAILED";
      const message = verifyError?.message ?? "Update trust verification failed.";
      const newState = {
        schemaVersion: UPDATE_SERVICE_STATE_VERSION,
        lastAcceptedVersion: this.state?.lastAcceptedVersion ?? null,
        lastMetadataHash: this.state?.lastMetadataHash ?? null,
        lastCheckAt: now,
        expiresAt: this.state?.expiresAt ?? null,
        status: "error",
        lastError: code,
      };
      atomicWrite(this.statePath, newState);
      this.state = newState;
      this.loaded = true;
      throw new UpdateServiceError(code, message);
    }

    const version = metadata.version ?? metadata.schemaVersion ?? metadata.metadataVersion;
    const expiresAt = metadata.expiresAt ?? metadata.expiry ?? metadata.expires;
    const hash = sha256Hex(canonicalJson(metadata));
    const newState = {
      schemaVersion: UPDATE_SERVICE_STATE_VERSION,
      lastAcceptedVersion: version,
      lastMetadataHash: hash,
      lastCheckAt: now,
      expiresAt,
      status: "ok",
      lastError: null,
    };
    atomicWrite(this.statePath, newState);
    this.state = newState;
    this.loaded = true;
    return { ok: true, version, expiresAt, hash, status: "ok" };
  }

  // Convenience aliases.
  verify(...args) { return this.check(...args); }
  verifyUpdate(...args) { return this.check(...args); }
  verifyUpdateTrust(...args) { return this.check(...args); }
  checkFile(path, options = {}) { return this.check(path, options); }
  checkMetadata(metadata, options = {}) { return this.check(metadata, options); }
}

// Standalone helpers for callers that do not want a class instance.
export async function checkUpdateTrustService(statePath, metadata, options = {}) {
  const service = new UpdateService({ statePath, trustedKeys: options.trustedKeys ?? options.keys });
  return service.check(metadata, options);
}

export function createUpdateService(options = {}) { return new UpdateService(options); }

export default {
  UpdateService,
  UpdateServiceError,
  createUpdateService,
  checkUpdateTrustService,
};
