// Durable terminal transaction settlement log (Piece 18, roadmap 2.2).
// One entry per terminal transaction that has a fee hold. The whole state
// snapshot uses the Piece 16 atomic store helper and an identity-bound
// high-water sidecar, the same pattern as the Piece 17 transition log.
import {
  atomicWriteFile,
  atomicWriteHighWater,
  highWaterPath,
  loadHighWater,
  readRegularFileText,
  sha256Hex,
  verifyHighWater,
} from "./atomic-store-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const STORE = "tx-settlement-log";
const VERSION = 1;
const MAX_BYTES = 16 * 1024 * 1024;
const HASH_64 = /^[0-9a-f]{64}$/;
const AMOUNT = /^(0|[1-9][0-9]*)$/;
const OUTCOMES = new Set(["Committed", "ExecutionFailed", "Expired", "Cancelled", "NetworkFailure", "Rejected"]);
const ENTRY_KEYS = [
  "seq", "txId", "holdId", "held", "admissionFee", "admissionReason",
  "executionFee", "executionReason", "charged", "refunded", "reason",
  "outcome", "height", "blockHash", "at",
];
const DOCUMENT_KEYS = ["version", "store", "identity", "sequence", "entries"];

const CODES = Object.freeze({
  highwaterMissing: "SETTLEMENT_LOG_SIDECAR_MISSING",
  highwaterCorrupt: "SETTLEMENT_LOG_SIDECAR_CORRUPT",
  highwaterTooLarge: "SETTLEMENT_LOG_SIDECAR_TOO_LARGE",
  identityMismatch: "SETTLEMENT_LOG_IDENTITY_MISMATCH",
  rollback: "SETTLEMENT_LOG_ROLLBACK",
  hashMismatch: "SETTLEMENT_LOG_HASH_MISMATCH",
  stateMissing: "SETTLEMENT_LOG_STATE_MISSING",
});

function fail(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function reason(value, nullable = false) {
  if (value === null) return nullable;
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function amount(value) {
  return typeof value === "string" && AMOUNT.test(value) && BigInt(value) >= 0n;
}

function validateEntry(entry, { corrupt = false } = {}) {
  const bad = (code = "SETTLEMENT_LOG_CORRUPT") => {
    throw fail(corrupt ? "SETTLEMENT_LOG_CORRUPT" : code);
  };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().join("|") !== [...ENTRY_KEYS].sort().join("|")) bad();
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) bad("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
  if (typeof entry.txId !== "string" || !HASH_64.test(entry.txId)) bad();
  if (entry.holdId !== null && (typeof entry.holdId !== "string" || entry.holdId.length === 0 || entry.holdId.length > 128)) bad();
  if (!OUTCOMES.has(entry.outcome)) bad();
  if (!reason(entry.reason) || !reason(entry.admissionReason) || !reason(entry.executionReason)) bad();
  if (!amount(entry.held) || !amount(entry.admissionFee) || !amount(entry.executionFee) ||
      !amount(entry.charged) || !amount(entry.refunded)) bad();
  const held = BigInt(entry.held);
  const admission = BigInt(entry.admissionFee);
  const execution = BigInt(entry.executionFee);
  const charged = BigInt(entry.charged);
  const refunded = BigInt(entry.refunded);
  if (admission + execution !== charged || charged + refunded !== held) bad();
  if (entry.height !== null && (!Number.isSafeInteger(entry.height) || entry.height < 0)) bad();
  if (entry.blockHash !== null && (typeof entry.blockHash !== "string" || !HASH_64.test(entry.blockHash))) bad();
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) bad();
}

function validateSettlementShape(entry, { corrupt = false } = {}) {
  const bad = (code = "SETTLEMENT_LOG_CORRUPT") => {
    throw fail(corrupt ? "SETTLEMENT_LOG_CORRUPT" : code);
  };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      typeof entry.txId !== "string" || !HASH_64.test(entry.txId)) bad();
  if (!OUTCOMES.has(entry.outcome)) bad();
  if (!reason(entry.reason) || !reason(entry.admissionReason) || !reason(entry.executionReason)) bad();
  for (const key of ["held", "admissionFee", "executionFee", "charged", "refunded"]) {
    if (!amount(entry[key])) bad();
  }
  const held = BigInt(entry.held);
  const admission = BigInt(entry.admissionFee);
  const execution = BigInt(entry.executionFee);
  const charged = BigInt(entry.charged);
  const refunded = BigInt(entry.refunded);
  if (admission + execution !== charged || charged + refunded !== held) bad();
  if (entry.holdId !== null && (typeof entry.holdId !== "string" || entry.holdId.length === 0 || entry.holdId.length > 128)) bad();
  if (entry.height !== null && (!Number.isSafeInteger(entry.height) || entry.height < 0)) bad();
  if (entry.blockHash !== null && (typeof entry.blockHash !== "string" || !HASH_64.test(entry.blockHash))) bad();
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) bad();
}

export class TxSettlementLog {
  #path;
  #sidecar;
  #identity;
  #entries = [];
  #byTxId = new Map();
  #sequence = 0;
  #stateHash = null;
  #poisoned = null;
  #loaded = false;

  constructor(path, { identity }) {
    if (typeof identity !== "string" || identity.length === 0) throw fail("SETTLEMENT_LOG_IDENTITY_MISMATCH");
    this.#path = path;
    this.#sidecar = highWaterPath(path);
    this.#identity = identity;
  }

  get entries() { return this.#entries.map((entry) => ({ ...entry })); }
  get sequence() { return this.#sequence; }
  get stateHash() { return this.#stateHash; }

  has(txId) { return this.#byTxId.has(txId); }
  get(txId) {
    const entry = this.#byTxId.get(txId);
    return entry === undefined ? null : { ...entry };
  }

  #document(entries) {
    return { version: VERSION, store: STORE, identity: this.#identity, sequence: entries.length, entries };
  }

  load() {
    const text = readRegularFileText(this.#path, {
      maxBytes: MAX_BYTES,
      tooLargeCode: "SETTLEMENT_LOG_TOO_LARGE",
      unsafeCode: "SETTLEMENT_LOG_UNSAFE_FILE",
      readCode: "SETTLEMENT_LOG_READ_FAILED",
    });
    const anchor = loadHighWater(this.#sidecar, { store: STORE, identity: this.#identity, codes: CODES });
    const stateExists = text !== null;
    const stateHash = stateExists ? sha256Hex(text) : null;
    let document = null;
    if (stateExists) {
      try {
        document = parseJsonWithoutDuplicateKeys(text);
      } catch (error) {
        throw fail("SETTLEMENT_LOG_CORRUPT_JSON", error);
      }
      if (document === null || typeof document !== "object" || Array.isArray(document) ||
          Object.keys(document).sort().join("|") !== [...DOCUMENT_KEYS].sort().join("|")) {
        throw fail("SETTLEMENT_LOG_CORRUPT");
      }
      if (document.version !== VERSION || document.store !== STORE || document.identity !== this.#identity) {
        if (document.identity !== this.#identity) throw fail("SETTLEMENT_LOG_IDENTITY_MISMATCH");
        throw fail("SETTLEMENT_LOG_CORRUPT");
      }
      if (!Array.isArray(document.entries) || document.sequence !== document.entries.length) {
        throw fail("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
      }
    }
    const sequence = document === null ? 0 : document.sequence;
    const verdict = verifyHighWater({ anchor, sequence, stateHash, codes: CODES, allowMissingEmpty: true, stateExists });
    const entries = [];
    const byTxId = new Map();
    if (document !== null) {
      for (const [index, raw] of document.entries.entries()) {
        validateEntry(raw, { corrupt: true });
        if (raw.seq !== index + 1) throw fail("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
        if (byTxId.has(raw.txId)) throw fail("FEE_DOUBLE_DEBIT");
        const entry = Object.freeze({ ...raw });
        byTxId.set(entry.txId, entry);
        entries.push(entry);
      }
    }
    if (verdict.needsAnchor) {
      try {
        atomicWriteHighWater(this.#sidecar, { store: STORE, identity: this.#identity, sequence, stateHash });
      } catch (error) {
        throw fail("SETTLEMENT_LOG_SIDECAR_WRITE_FAILED", error);
      }
    }
    this.#entries = entries;
    this.#byTxId = byTxId;
    this.#sequence = sequence;
    this.#stateHash = stateHash;
    this.#loaded = true;
    return this;
  }

  #assertLoaded() {
    if (!this.#loaded) throw fail("SETTLEMENT_LOG_READ_FAILED");
    if (this.#poisoned !== null) throw fail("SETTLEMENT_LOG_POISONED", this.#poisoned);
  }

  append(raw) {
    this.#assertLoaded();
    validateSettlementShape(raw);
    if (this.#byTxId.has(raw.txId)) throw fail("FEE_DOUBLE_DEBIT");
    const entry = {
      seq: this.#sequence + 1,
      txId: raw.txId,
      holdId: raw.holdId ?? null,
      held: String(raw.held),
      admissionFee: String(raw.admissionFee),
      admissionReason: raw.admissionReason,
      executionFee: String(raw.executionFee),
      executionReason: raw.executionReason,
      charged: String(raw.charged),
      refunded: String(raw.refunded),
      reason: raw.reason,
      outcome: raw.outcome,
      height: raw.height ?? null,
      blockHash: raw.blockHash ?? null,
      at: raw.at,
    };
    validateEntry(entry);
    const entries = [...this.#entries, Object.freeze(entry)];
    const text = JSON.stringify(this.#document(entries));
    const stateHash = sha256Hex(text);
    try {
      atomicWriteFile(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("SETTLEMENT_LOG_WRITE_FAILED", error);
    }
    try {
      atomicWriteHighWater(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence: entries.length,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("SETTLEMENT_LOG_SIDECAR_WRITE_FAILED", error);
    }
    this.#entries = entries;
    this.#byTxId.set(entry.txId, entries[entries.length - 1]);
    this.#sequence = entries.length;
    this.#stateHash = stateHash;
    return { ...entry };
  }
}

export { CODES as SETTLEMENT_LOG_CODES, STORE as TX_SETTLEMENT_LOG_STORE };
