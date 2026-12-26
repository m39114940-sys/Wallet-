// Durable witness high-water mark for one validator identity.
//
// Every signing intent this node makes (proposal or vote) advances a durable
// state file and fsynced high-water sidecar before the signer is called. The
// state file is replaced atomically (temp + fsync + rename + directory fsync).
// After a restart startup refuses corrupt, truncated, foreign, or rolled-back
// state instead of ignoring torn lines. Any attempt to sign below the highest
// recorded (height, round) is still refused with WITNESS_ROLLBACK.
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

export const WITNESS_JOURNAL_VERSION = 2;
export const KINDS = new Set(["proposal", "vote"]);
const STORE_NAME = "witness-highwater";
const STATE_STORE = "SNN-WITNESS-HIGHWATER-V1";
const STATE_KEYS = ["chainId", "checksum", "high", "sequence", "store", "version"];
const HIGH_KEYS = ["height", "kind", "round"];
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 1_000_000;
const HASH = /^[0-9a-f]{64}$/;

const CODES = Object.freeze({
  corrupt: "WITNESS_HIGHWATER_CORRUPT",
  corruptJson: "WITNESS_HIGHWATER_CORRUPT_JSON",
  tooLarge: "WITNESS_HIGHWATER_TOO_LARGE",
  unsafe: "WITNESS_HIGHWATER_UNSAFE_FILE",
  readFailed: "WITNESS_HIGHWATER_READ_FAILED",
  hashMismatch: "WITNESS_HIGHWATER_HASH_MISMATCH",
  identityMismatch: "WITNESS_HIGHWATER_IDENTITY_MISMATCH",
  rollback: "WITNESS_HIGHWATER_ROLLBACK",
  highwaterMissing: "WITNESS_HIGHWATER_SIDECAR_MISSING",
  highwaterCorrupt: "WITNESS_HIGHWATER_SIDECAR_CORRUPT",
  highwaterTooLarge: "WITNESS_HIGHWATER_SIDECAR_TOO_LARGE",
  stateMissing: "WITNESS_HIGHWATER_STATE_MISSING",
  writeFailed: "WITNESS_HIGHWATER_WRITE_FAILED",
  poisoned: "WITNESS_HIGHWATER_POISONED",
  budget: "WITNESS_HIGHWATER_BUDGET_EXCEEDED",
});

function coded(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

export class WitnessRollbackError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "WitnessRollbackError";
    this.code = "WITNESS_ROLLBACK";
    this.details = details;
  }
}

function isInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function stateChecksum({ chainId, sequence, high }) {
  return sha256Hex(JSON.stringify([
    STATE_STORE,
    WITNESS_JOURNAL_VERSION,
    chainId,
    sequence,
    high === null ? null : high.height,
    high === null ? null : high.round,
    high === null ? null : high.kind,
  ]));
}

function validateState(document, expectedChainId, maxEntries = MAX_ENTRIES) {
  if (!document || typeof document !== "object" || Array.isArray(document) ||
      Object.keys(document).sort().join("|") !== STATE_KEYS.join("|") ||
      document.version !== WITNESS_JOURNAL_VERSION || document.store !== STATE_STORE) {
    throw coded(CODES.corrupt);
  }
  if (typeof document.chainId !== "string" || document.chainId.length === 0 ||
      document.chainId.length > 128) {
    throw coded(CODES.corrupt);
  }
  if (document.chainId !== expectedChainId) throw coded(CODES.identityMismatch);
  if (!isInt(document.sequence) || document.sequence > MAX_ENTRIES) {
    throw coded(CODES.corrupt);
  }
  if (document.sequence > maxEntries) throw coded(CODES.budget);
  let high = null;
  if (document.high !== null) {
    if (!document.high || typeof document.high !== "object" || Array.isArray(document.high) ||
        Object.keys(document.high).sort().join("|") !== HIGH_KEYS.join("|") ||
        !isInt(document.high.height) || !isInt(document.high.round) ||
        typeof document.high.kind !== "string" || !KINDS.has(document.high.kind)) {
      throw coded(CODES.corrupt);
    }
    high = { height: document.high.height, round: document.high.round, kind: document.high.kind };
  }
  if ((document.sequence === 0) !== (high === null)) throw coded(CODES.corrupt);
  if (typeof document.checksum !== "string" || !HASH.test(document.checksum)) {
    throw coded(CODES.corrupt);
  }
  if (stateChecksum({ chainId: document.chainId, sequence: document.sequence, high }) !==
      document.checksum) {
    throw coded(CODES.hashMismatch);
  }
  return { sequence: document.sequence, high };
}

export class WitnessHighWaterStore {
  constructor(path, { storageLock = null, chainId = null, maxEntries = MAX_ENTRIES, maxBytes = MAX_STATE_BYTES } = {}) {
    if (typeof path !== "string" || path.length === 0) {
      throw new TypeError("witness journal path is required");
    }
    if (typeof chainId !== "string" || chainId.length === 0 || chainId.length > 128) {
      throw new TypeError("witness journal chainId is required");
    }
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ENTRIES ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_STATE_BYTES) {
      throw coded(CODES.budget);
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.path = path;
    this.anchorPath = highWaterPath(path);
    this.storageLock = storageLock;
    this.chainId = chainId;
    this.high = null; // { height, round, kind }
    this.entries = 0;
    this.sequence = 0;
    this.loaded = false;
    this.failed = false;
  }

  #assertUsable() {
    if (this.failed) throw coded(CODES.poisoned);
    if (this.storageLock) this.storageLock.assertHeld?.();
  }

  #stateText(high, sequence) {
    const checksum = stateChecksum({ chainId: this.chainId, sequence, high });
    return JSON.stringify({
      version: WITNESS_JOURNAL_VERSION,
      store: STATE_STORE,
      chainId: this.chainId,
      sequence,
      high,
      checksum,
    }) + "\n";
  }

  load() {
    if (this.storageLock) this.storageLock.assertHeld?.();
    if (this.failed) throw coded(CODES.poisoned);
    const text = readRegularFileText(this.path, {
      maxBytes: this.maxBytes,
      tooLargeCode: CODES.tooLarge,
      unsafeCode: CODES.unsafe,
      readCode: CODES.readFailed,
    });
    const anchor = loadHighWater(this.anchorPath, {
      store: STORE_NAME,
      identity: this.chainId,
      codes: CODES,
    });
    if (text === null) {
      if (anchor !== null) throw coded(CODES.stateMissing);
      this.high = null;
      this.entries = 0;
      this.sequence = 0;
      this.bytes = 0;
      this.loaded = true;
      return this.high;
    }
    let document;
    try {
      document = parseJsonWithoutDuplicateKeys(text);
    } catch (error) {
      throw coded(CODES.corruptJson, error);
    }
    const { sequence, high } = validateState(document, this.chainId, this.maxEntries);
    if (Buffer.byteLength(text, "utf8") > this.maxBytes) throw coded(CODES.budget);
    const check = verifyHighWater({
      anchor,
      sequence,
      stateHash: sha256Hex(text),
      codes: CODES,
    });
    this.high = high === null ? null : { ...high };
    this.entries = sequence;
    this.sequence = sequence;
    this.bytes = Buffer.byteLength(text, "utf8");
    if (check.needsAnchor) {
      try {
        atomicWriteHighWater(this.anchorPath, {
          store: STORE_NAME,
          identity: this.chainId,
          sequence,
          stateHash: sha256Hex(text),
        });
      } catch (error) {
        throw coded(CODES.writeFailed, error);
      }
    }
    this.loaded = true;
    return this.high;
  }

  highest() {
    return this.high;
  }

  verificationSummary() {
    return storageVerificationSummary("witness-highwater", this.sequence, {
      entries: this.sequence,
      bytes: this.bytes,
    });
  }

  // Refuse anything below the durable high-water mark, then persist the new mark
  // before returning so a crash right after signing cannot lose it. A repeat of the
  // same slot is allowed and does not move the mark: consensus safety already replays
  // the original target for a slot this validator used before.
  assertAbove({ height, round }) {
    if (!isInt(height) || !isInt(round)) throw new TypeError("height and round must be non-negative safe integers");
    if (this.high === null) return;
    if (height > this.high.height) return;
    if (height === this.high.height && round >= this.high.round) return;
    throw new WitnessRollbackError("محاولة توقيع تحت أعلى witness مسجل؛ رُفضت.", { height, round, high: this.high });
  }

  record({ height, round, kind }) {
    if (!isInt(height) || !isInt(round)) throw new TypeError("height and round must be non-negative safe integers");
    if (typeof kind !== "string" || !KINDS.has(kind)) throw new TypeError("unknown signing kind");
    this.#assertUsable();
    this.assertAbove({ height, round });
    // The same slot repeats legitimately (proposal, then votes); the mark only moves forward.
    if (this.high !== null && height === this.high.height && round === this.high.round) {
      return null;
    }
    if (this.sequence >= this.maxEntries) throw coded(CODES.budget);
    const high = { height, round, kind };
    const sequence = this.sequence + 1;
    const text = this.#stateText(high, sequence);
    if (Buffer.byteLength(text, "utf8") > this.maxBytes) throw coded(CODES.budget);
    const stateHash = sha256Hex(text);
    try {
      atomicWriteFile(this.path, text, { mode: 0o600 });
      atomicWriteHighWater(this.anchorPath, {
        store: STORE_NAME,
        identity: this.chainId,
        sequence,
        stateHash,
      });
    } catch (error) {
      this.failed = true;
      throw coded(CODES.writeFailed, error);
    }
    this.high = high;
    this.entries = sequence;
    this.sequence = sequence;
    this.bytes = Buffer.byteLength(text, "utf8");
    return { v: WITNESS_JOURNAL_VERSION, chainId: this.chainId, height, round, kind, at: Date.now() };
  }
}

export default WitnessHighWaterStore;
