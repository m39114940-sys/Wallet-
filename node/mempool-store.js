// Durable bounded mempool snapshot (Piece 18, roadmap 2.4 remainder).
// Stores queued and selected transactions with the Piece 16 atomic store helper
// and an identity-bound high-water sidecar. The snapshot is one atomic file:
// a crash leaves either the previous good state or the next complete state.
import {
  atomicWriteFile,
  atomicWriteHighWater,
  highWaterPath,
  loadHighWater,
  readRegularFileText,
  sha256Hex,
  storageVerificationSummary,
  verifyHighWater,
} from "./atomic-store-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const STORE = "mempool-store";
const VERSION = 1;
const HASH_64 = /^[0-9a-f]{64}$/;
const DOCUMENT_KEYS = ["version", "store", "identity", "sequence", "entries"];

const CODES = Object.freeze({
  highwaterMissing: "MEMPOOL_SIDECAR_MISSING",
  highwaterCorrupt: "MEMPOOL_SIDECAR_CORRUPT",
  highwaterTooLarge: "MEMPOOL_SIDECAR_TOO_LARGE",
  identityMismatch: "MEMPOOL_IDENTITY_MISMATCH",
  rollback: "MEMPOOL_ROLLBACK",
  hashMismatch: "MEMPOOL_HASH_MISMATCH",
  stateMissing: "MEMPOOL_STATE_MISSING",
});

function fail(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function txBytes(tx) {
  return Buffer.byteLength(JSON.stringify(tx), "utf8");
}

export class MempoolStore {
  #path;
  #sidecar;
  #identity;
  #maxEntries;
  #maxBytes;
  #atomicWrite;
  #atomicWriteAnchor;
  #entries = [];
  #sequence = 0;
  #stateHash = null;
  #stateBytes = 0;
  #poisoned = null;
  #loaded = false;

  constructor(path, {
    identity,
    maxEntries,
    maxBytes,
    atomicWrite = atomicWriteFile,
    atomicWriteAnchor = atomicWriteHighWater,
  }) {
    if (typeof identity !== "string" || identity.length === 0) throw fail("MEMPOOL_IDENTITY_MISMATCH");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw fail("MEMPOOL_FULL");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fail("MEMPOOL_BYTES_FULL");
    if (typeof atomicWrite !== "function" || typeof atomicWriteAnchor !== "function") throw fail("MEMPOOL_WRITE_FAILED");
    this.#path = path;
    this.#sidecar = highWaterPath(path);
    this.#identity = identity;
    this.#maxEntries = maxEntries;
    this.#maxBytes = maxBytes;
    this.#atomicWrite = atomicWrite;
    this.#atomicWriteAnchor = atomicWriteAnchor;
  }

  get entries() { return this.#entries.map((tx) => structuredClone(tx)); }
  get sequence() { return this.#sequence; }
  get stateHash() { return this.#stateHash; }
  get maxEntries() { return this.#maxEntries; }
  get maxBytes() { return this.#maxBytes; }
  get usage() {
    return Object.freeze({
      entries: this.#entries.length,
      bytes: this.#stateBytes,
      maxEntries: this.#maxEntries,
      maxBytes: this.#maxBytes,
    });
  }
  verificationSummary() {
    return storageVerificationSummary(STORE, this.#sequence, this.usage);
  }

  #validateEntries(rawEntries, { corrupt = false } = {}) {
    const bad = (code) => { throw fail(corrupt ? "MEMPOOL_CORRUPT" : code); };
    if (!Array.isArray(rawEntries)) bad("MEMPOOL_CORRUPT");
    if (rawEntries.length > this.#maxEntries) bad("MEMPOOL_FULL");
    let bytes = 0;
    const seen = new Set();
    for (const tx of rawEntries) {
      if (tx === null || typeof tx !== "object" || Array.isArray(tx)) bad("MEMPOOL_CORRUPT");
      let text;
      try {
        text = JSON.stringify(tx);
      } catch {
        bad("MEMPOOL_CORRUPT");
      }
      bytes += Buffer.byteLength(text, "utf8");
      if (bytes > this.#maxBytes) bad("MEMPOOL_BYTES_FULL");
      if (seen.has(text)) bad("MEMPOOL_CORRUPT");
      seen.add(text);
    }
    return bytes;
  }

  load() {
    const maxFileBytes = Math.min(64 * 1024 * 1024 + 2 * 1024 * 1024, this.#maxBytes + 1024 * 1024);
    const text = readRegularFileText(this.#path, {
      maxBytes: maxFileBytes,
      tooLargeCode: "MEMPOOL_TOO_LARGE",
      unsafeCode: "MEMPOOL_UNSAFE_FILE",
      readCode: "MEMPOOL_READ_FAILED",
    });
    const anchor = loadHighWater(this.#sidecar, { store: STORE, identity: this.#identity, codes: CODES });
    const stateExists = text !== null;
    const stateHash = stateExists ? sha256Hex(text) : null;
    let document = null;
    if (stateExists) {
      try {
        document = parseJsonWithoutDuplicateKeys(text);
      } catch (error) {
        throw fail("MEMPOOL_CORRUPT_JSON", error);
      }
      if (document === null || typeof document !== "object" || Array.isArray(document) ||
          Object.keys(document).sort().join("|") !== [...DOCUMENT_KEYS].sort().join("|")) {
        throw fail("MEMPOOL_CORRUPT");
      }
      if (document.version !== VERSION || document.store !== STORE || document.identity !== this.#identity) {
        if (document.identity !== this.#identity) throw fail("MEMPOOL_IDENTITY_MISMATCH");
        throw fail("MEMPOOL_CORRUPT");
      }
      if (!Number.isSafeInteger(document.sequence) || document.sequence < 1 || !Array.isArray(document.entries)) {
        throw fail("MEMPOOL_CORRUPT_SEQUENCE");
      }
    }
    const sequence = document === null ? 0 : document.sequence;
    const verdict = verifyHighWater({ anchor, sequence, stateHash, codes: CODES, allowMissingEmpty: true, stateExists });
    let entries = [];
    if (document !== null) {
      this.#validateEntries(document.entries, { corrupt: true });
      entries = document.entries.map((tx) => Object.freeze(structuredClone(tx)));
    }
    if (verdict.needsAnchor) {
      try {
        this.#atomicWriteAnchor(this.#sidecar, { store: STORE, identity: this.#identity, sequence, stateHash });
      } catch (error) {
        throw fail("MEMPOOL_SIDECAR_WRITE_FAILED", error);
      }
    }
    this.#entries = entries;
    this.#sequence = sequence;
    this.#stateHash = stateHash;
    this.#stateBytes = stateExists ? Buffer.byteLength(text, "utf8") : 0;
    this.#loaded = true;
    return this;
  }

  #assertLoaded() {
    if (!this.#loaded) throw fail("MEMPOOL_READ_FAILED");
    if (this.#poisoned !== null) throw fail("MEMPOOL_POISONED", this.#poisoned);
  }

  // Checks the count and byte budgets without writing or changing stored state.
  // Chain admission uses this before it mutates a pending pool, so a full store
  // refuses the new entry instead of accepting it and then failing to persist it.
  assertCapacity(rawEntries) {
    this.#assertLoaded();
    if (!Array.isArray(rawEntries)) throw fail("MEMPOOL_CORRUPT");
    if (rawEntries.length > this.#maxEntries) throw fail("MEMPOOL_FULL");
    this.#validateEntries(rawEntries);
  }

  save(rawEntries) {
    this.#assertLoaded();
    if (!Array.isArray(rawEntries)) throw fail("MEMPOOL_CORRUPT");
    if (rawEntries.length > this.#maxEntries) throw fail("MEMPOOL_FULL");
    this.#validateEntries(rawEntries);
    const entries = rawEntries.map((tx) => structuredClone(tx));
    const sequence = this.#sequence + 1;
    const document = { version: VERSION, store: STORE, identity: this.#identity, sequence, entries };
    const text = JSON.stringify(document);
    const stateHash = sha256Hex(text);
    try {
      this.#atomicWrite(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("MEMPOOL_WRITE_FAILED", error);
    }
    try {
      this.#atomicWriteAnchor(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("MEMPOOL_SIDECAR_WRITE_FAILED", error);
    }
    this.#entries = entries.map((tx) => Object.freeze(tx));
    this.#sequence = sequence;
    this.#stateHash = stateHash;
    this.#stateBytes = Buffer.byteLength(text, "utf8");
    return sequence;
  }
}

export { CODES as MEMPOOL_STORE_CODES, STORE as MEMPOOL_STORE_NAME };
